'use strict';
const { randomUUID, createHash } = require('node:crypto');
const OP = 'operator';
const active = new Set(['pending','accepted','delivered']);
const closed = new Set(['accepted','cancelled']);
const ops = new Set(['send','delegate','bind','accept','deliver','approve','cancel']);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}

function stale(job, project) {
  const task = project?.tasks.find(t => t.id === job.taskId);
  return !task || task.rev !== job.rev || closed.has(task.state);
}

// A project is supplied by the trusted shell, never by the agent. No terminal
// input is synthesized. Only explicit receipt/accept/deliver transitions count.
function createTeam({ ledger, list, context }) {
  async function view(actor) {
    const [db, sessions] = await Promise.all([ledger.read(),list()]);
    const project = context();
    const pid = project?.id ?? null;
    const operator = actor === OP;
    // The PTY manager reserves a record before git worktree add has finished.
    const visible = sessions.filter(s=>s.cwd!==null).map(s => ({...s, projectId:db.sessions[s.id] ?? null}));
    if (!operator) {
      check(visible.some(s=>s.id===actor && s.state==='running' && s.projectId===pid),'会话无权访问当前项目');
    }
    const mine = entry => entry.projectId === pid &&
      (operator || entry.from === actor || entry.to === actor);
    return {
      project, self:actor,
      sessions: visible.filter(s=>s.projectId===pid || (operator && !s.projectId)).map(s=>
        operator ? s : {id:s.id,cli:s.cli,state:s.state,projectId:s.projectId}),
      jobs:db.jobs.filter(mine).map(j=>({...j,stale:stale(j,project)})),
      messages:db.messages.filter(mine).slice(-500),
    };
  }
  async function handle(actor, input) {
    check(actor===OP || uuid.test(actor),'无效身份');
    check(input && typeof input==='object' && !Array.isArray(input),'无效请求');
    const {op, requestId, to, replyTo, taskId, rev, jobId} = input;
    if (op==='list') return view(actor);
    check(ops.has(op) && typeof requestId==='string' && uuid.test(requestId),'操作或请求编号无效');
    const operator = actor===OP;
    check(operator || !['bind','approve','cancel'].includes(op),'只有操作员可以执行此操作');
    check(input.text==null || typeof input.text==='string','正文格式无效');
    const text = input.text?.trim() || '';
    check(text.length<=4000 && !text.includes('\0'),'正文超过 4000 字或含无效字符');
    if (op==='send'||op==='deliver') check(text,'请填写正文或交付摘要');
    for(const id of [to,replyTo,taskId,jobId]) if(id!=null)
      check(typeof id==='string' && id.length<=256,'编号格式无效');
    const pid = context()?.id ?? null;
    const digest = createHash('sha256').update(JSON.stringify([pid,op,to,replyTo,taskId,rev,jobId,text])).digest('hex');
    const key = actor+':'+requestId;
    return ledger.transact(async db=>{
      const sessions = await list();
      const project = context();
      check((project?.id??null)===pid,'项目已切换，请刷新');
      function running(id) {
        check(sessions.some(s=>s.id===id && s.state==='running' && s.cwd!==null),'会话未运行');
      }
      function member(id) {
        if(id===OP) return;
        running(id);
        check((db.sessions[id]??null)===pid,'会话未绑定当前项目');
      }
      member(actor);
      const prior = db.receipts[key];
      if(prior){
        check(prior.digest===digest,'请求编号已用于不同操作');
        return prior.result;
      }
      const at = new Date().toISOString();
      const id = randomUUID();
      let result={id,op,at};
      if(op==='bind'){
        check(pid,'请从项目左侧打开工作台');
        running(to);
        check(!db.sessions[to] || db.sessions[to]===pid,'该会话已经绑定到其他项目');
        db.sessions[to]=pid;
      } else if(op==='send'){
        check(to!==actor,'请选择其他会话');
        member(to);
        if(replyTo) check(db.messages.some(m=>m.id===replyTo && m.projectId===pid &&
          m.from===to && m.to===actor),'无法回复此消息');
        db.messages.push({id,from:actor,to,text,at,projectId:pid,replyTo:replyTo||null});
      } else if(op==='delegate'){
        check(to!==OP && to!==actor,'请选择其他智能体');
        member(to);
        const task=project?.tasks.find(t=>t.id===taskId);
        check(task && rev===task.rev && !closed.has(task.state),'任务已更新或不可委派，请刷新');
        check(!db.jobs.some(j=>j.projectId===pid && j.taskId===taskId && active.has(j.status)),
          '该任务已有负责人，请先撤销原委派');
        db.jobs.push({id,projectId:pid,taskId,rev,title:task.title,acceptance:task.acceptance,
          from:actor,to,text,status:'pending',at,history:[{actor,op,at}]});
      } else {
        const job=db.jobs.find(j=>j.id===jobId && j.projectId===pid);
        check(job && (operator || job.to===actor),'无权处理此委派');
        check(active.has(job.status),'委派已结束');
        if(op!=='cancel') check(!stale(job,project),'任务版本已失效，请撤销后重新委派');
        if(op==='accept'||op==='deliver') member(job.to);
        const transition={accept:['pending','accepted'],deliver:['accepted','delivered'],
          approve:['delivered','approved'],cancel:[job.status,'cancelled']}[op];
        check(job.status===transition[0],'当前进度不允许此操作');
        if(op==='deliver')job.result=text;
        job.status=transition[1];
        job.history.push({actor,op,at});
        result={...result,jobId,status:job.status};
      }
      db.receipts[key]={digest,result};
      return result;
    });
  }
  async function readDelivery(projectId,taskId,rev) {
    const db=await ledger.read();
    const current=context();
    if(!current || current.id!==projectId) return null;
    const job=db.jobs.findLast(j=>j.projectId===projectId && j.taskId===taskId &&
      j.rev===rev && j.status==='approved' && !stale(j,current));
    return job ? {id:job.id,result:job.result,rev:job.rev} : null;
  }
  return {handle,readDelivery};
}
module.exports={createTeam};
