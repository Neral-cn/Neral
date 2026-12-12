import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startHost } from "../src/api/server.mjs";

const chromium = process.env.NERAL_PLAYWRIGHT
  ? (await import(pathToFileURL(resolve(process.env.NERAL_PLAYWRIGHT)).href)).chromium
  : (await import("playwright")).chromium;
const directory = mkdtempSync(join(tmpdir(), "neral-browser-"));
const evidence = resolve(process.env.NERAL_BROWSER_EVIDENCE ?? "dist/qa");
mkdirSync(evidence, { recursive: true });

let browser;
let host;
try {
  host = await startHost({ directory, port: 0 });
  browser = await chromium.launch({ headless: true, executablePath: process.env.NERAL_CHROMIUM || undefined });
  const owner = await browser.newContext({ locale: "en-US", reducedMotion: "reduce" });
  await owner.addInitScript(() => {
    const Original = window.EventSource;
    window.EventSource = class extends Original {
      constructor(...args) {
        super(...args);
        window.neralBrowserStream = this;
        this.addEventListener("change", (event) => { window.neralBrowserCursor = JSON.parse(event.data).cursor; });
      }
    };
  });
  const page = await owner.newPage();
  let snapshotReads = 0;
  page.on("request", (request) => { if (request.url().endsWith("/get_project_context")) snapshotReads++; });
  const clientErrors = [];
  page.on("pageerror", (error) => clientErrors.push(error.message));
  await page.goto(host.origin);
  for (const [width, height] of [[1440, 900], [1920, 1080], [1671, 941], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const metrics = await page.evaluate(async () => {
      const matches = await document.fonts.load('250 42px "Source Han Serif SC"', "Make collaboration simple. 让协作更简单");
      await document.fonts.ready;
      const title = document.querySelector("h1");
      const prompt = document.querySelector(".home-prompt");
      const rect = title.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth > innerWidth,
        center: (rect.y + rect.height / 2) / innerHeight,
        prompt: prompt.getBoundingClientRect().width / innerWidth,
        officialFont: matches.length === 1 && matches[0].status === "loaded",
        weight: getComputedStyle(title).fontWeight,
        caretAnimation: getComputedStyle(document.querySelector(".caret")).animationName,
      };
    });
    assert.equal(metrics.overflow, false);
    assert.equal(metrics.officialFont, true);
    assert.equal(metrics.weight, "250");
    assert.equal(metrics.caretAnimation, "none");
    assert.ok(Math.abs(metrics.center - 0.365) < 0.015);
    assert.ok(Math.abs(metrics.prompt - (width > 650 ? 0.64 : 0.9)) < 0.013);
    await page.screenshot({ path: join(evidence, "home-" + width + "x" + height + ".png") });
    console.log("PASS Home " + width + "×" + height + " " + JSON.stringify(metrics));
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.press("Tab");
  assert.equal(await page.locator(".skip-link").evaluate((element) => element === document.activeElement), true);
  await page.getByRole("button", { name: "切换到中文" }).click();
  await page.getByRole("heading", { name: "让协作更简单。" }).waitFor();
  await page.screenshot({ path: join(evidence, "home-zh-1440x900.png") });
  const prompt = page.getByRole("textbox", { name: "描述一项任务…" });
  await prompt.fill("/ne");
  await prompt.press("Tab");
  assert.equal(await prompt.inputValue(), "/new ");
  await prompt.fill("本地联调真实项目");
  await prompt.press("Enter");
  await page.getByRole("heading", { name: "起草项目" }).waitFor();
  await page.getByLabel("项目名称").fill("发布前检查");
  await page.getByLabel("姓名或显示名").fill("项目负责人");
  await page.getByLabel("项目代号").fill("owner");
  await page.getByRole("button", { name: "整理建项指令" }).click();
  assert.match(await page.getByRole("textbox", { name: "建项指令" }).inputValue(), /本地联调真实项目/);

  await page.goto(host.origin + "/#setup=" + host.access.setup);
  await page.getByRole("heading", { name: "项目", exact: true }).waitFor();
  const grant = (await (await owner.request.post(host.origin + "/api/agent-bindings", {
    data: { action: "create", host: "Codex" },
  })).json());
  const endpoint = (operation, input) => owner.request.post(host.origin + "/api/agent/commands/" + operation, {
    headers: { Authorization: "Bearer " + grant.credential },
    data: { input, idempotency_key: randomUUID() },
  });
  const created = await endpoint("create_project", {
    name: "发布前检查", goal: "浏览器联调", identity: { display_name: "负责人", handle: "owner" },
  });
  assert.equal(created.status(), 200);
  const { project_id } = await created.json();
  const { members: [pending] } = await (await endpoint("add_member_slots", {
    project_id, slots: [{ display_name: "内容编辑" }],
  })).json();
  await endpoint("set_member_preferences", { project_id, member_id: pending.member_id, strengths: ["文案校对"] });
  const plan = await (await endpoint("apply_task_plan", {
    project_id, plan_rev: 0, tasks: [{ title: "确认发布文案", assignee_member_id: pending.member_id, weight: 2 }],
  })).json();
  const projectPage = host.origin + "/#project?project=" + project_id;
  await page.goto(projectPage);
  await page.getByText("0%", { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, "workspace-1440x900.png") });
  await page.getByRole("link", { name: "邀请", exact: true }).click();
  await page.getByLabel("邀请对象").selectOption(pending.member_id);
  await page.getByRole("button", { name: "生成邀请" }).click();
  const invite = page.getByRole("textbox", { name: "邀请链接" });
  await invite.waitFor();

  const member = await browser.newContext({ locale: "zh-CN" });
  const memberPage = await member.newPage();
  memberPage.on("pageerror", (error) => clientErrors.push(error.message));
  await memberPage.goto(await invite.inputValue());
  await memberPage.getByRole("button", { name: "查询邀请" }).click();
  await memberPage.getByLabel("项目代号").fill("editor");
  await memberPage.getByRole("button", { name: "登记并加入" }).click();
  await memberPage.getByRole("heading", { name: "发布前检查" }).waitFor();
  await memberPage.getByRole("link", { name: "成员", exact: true }).click();
  await memberPage.getByText("文案校对", { exact: true }).waitFor();
  await memberPage.getByRole("link", { name: "我的任务" }).click();
  await memberPage.getByRole("link", { name: "确认发布文案" }).click();
  await memberPage.getByLabel("完成说明").fill("已核对");
  await page.goto(projectPage);
  await page.getByText("0%", { exact: true }).waitFor();
  await memberPage.getByRole("button", { name: "标记完成", exact: true }).click();
  await page.getByText("100%", { exact: true }).waitFor();
  const priorReads = snapshotReads;
  await page.evaluate(() => {
    const cursor = window.neralBrowserCursor;
    if (!Number.isInteger(cursor)) throw new Error("No real server event was observed");
    for (const duplicate of [cursor, cursor - 1]) window.neralBrowserStream.dispatchEvent(
      new MessageEvent("change", { data: JSON.stringify({ cursor: duplicate, events: [] }) }));
  });
  await page.waitForTimeout(300);
  assert.equal(snapshotReads, priorReads, "duplicate and earlier events must not reload the snapshot");
  await page.getByRole("link", { name: "任务管理" }).click();
  await page.getByRole("link", { name: "确认发布文案" }).click();
  await page.getByRole("button", { name: "重新打开任务" }).click();
  await page.locator("dd").filter({ hasText: /^待完成$/ }).waitFor();
  await memberPage.getByRole("link", { name: "总览", exact: true }).click();
  await memberPage.getByText("0%", { exact: true }).waitFor();
  await memberPage.getByRole("link", { name: "我的任务" }).click();
  await memberPage.getByRole("link", { name: "确认发布文案" }).click();
  await memberPage.getByLabel("完成说明").fill("按旧修订尝试完成");
  const task_id = plan.tasks[0].task_id;
  const latest = await owner.request.post(host.origin + "/api/commands/get_task", { data: { input: { project_id, task_id } } });
  const { task_rev } = await latest.json();
  const edited = await owner.request.post(host.origin + "/api/commands/update_task", {
    data: { input: { project_id, task_id, task_rev, description: "更新后的说明" }, idempotency_key: randomUUID() },
  });
  assert.equal(edited.status(), 200);
  await memberPage.getByRole("button", { name: "标记完成", exact: true }).click();
  await memberPage.getByText("操作基线已经过期。请核对最新数据后重新提交。", { exact: true }).waitFor();
  await memberPage.getByText("更新后的说明", { exact: true }).waitFor();

  await member.setOffline(true);
  await memberPage.getByText("连接中断，正在重连", { exact: true }).waitFor({ timeout: 18000 });
  await member.setOffline(false);
  await memberPage.getByText("正在接收项目更新", { exact: true }).waitFor({ timeout: 18000 });
  await page.getByRole("link", { name: "成员", exact: true }).click();
  await page.getByRole("button", { name: "撤销设备", exact: true }).click();
  await memberPage.getByRole("heading", { name: "项目授权已失效" }).waitFor({ timeout: 10000 });
  assert.ok(plan.tasks[0].task_id);
  assert.deepEqual(clientErrors, []);
  console.log("PASS Browser draft, invitation, slot claim, preferences, weighted progress, reopen, duplicate/older events, revision conflict, offline recovery, session revocation");
} finally {
  await browser?.close();
  await host?.stop();
  rmSync(directory, { recursive: true, force: true });
}
