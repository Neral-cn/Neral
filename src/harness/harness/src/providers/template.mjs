export async function templateProvider({ input, signal, reserveRound, recordUsage, readVersion }) {
  await reserveRound();
  for (const version of input.input_manifest) await readVersion(version.version_id);
  signal.throwIfAborted();
  const rows = [
    "# " + input.title, "", "项目目标：" + input.goal, "", "## 验收条件", input.acceptance, "",
    "## 执行记录", "已读取项目目标及当前任务的验收条件。",
    "本文件由本地演示执行器按模板生成，供成员检查与补充。", "", "## 引用的交付版本",
    ...(input.input_manifest.length ? input.input_manifest.map(v =>
      "- " + (v.name ?? v.version_id) + " · v" + (v.version ?? 1) + " · " + v.version_id) : ["无前置文件。"]),
  ];
  await recordUsage({ input_tokens: 0, output_tokens: 0 });
  return { summary: "已生成本地演示交付", artifacts: [
    { name: input.title.replace(/[\x00-\x1f/\\]/g, "_").slice(0, 122) + ".md", bytes: rows.join("\n") },
  ] };
}
