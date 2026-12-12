// Require an explicit command. Mentions, questions and negations stay in chat.
export function projectGoal(input) {
  const text = input.trim();
  const command = /^\/(?:goal|project|new)(?![\w-])\s*[:：]?\s*/i.exec(text);
  if (command) return text.slice(command[0].length).replace(/^(?:新建|创建)项目[：:\s]*/u,'').trim();
  const match = /^(?:(?:请|麻烦)\s*)?(?:(?:帮我|给我|为我|我们来|我要|我想)\s*)?(?:(?:创建|新建|建立|建|开|做|启动)\s*(?:一个|个)?\s*新?\s*项目|新项目(?=$|[\s:：])|(?:please\s+)?(?:create|start|new)\s+(?:(?:a|the)\s+)?(?:new\s+)?project\b)/iu.exec(text);
  if (!match || /[?？]$/.test(text)) return null;
  const rest = text.slice(match[0].length).trim();
  if (/^(?:的|时|后|前|需要|要注意|怎么|如何|为什么|是否|可以|有什么|会|能否|吗|流程|步骤)/.test(rest)) return null;
  return rest.replace(/^[，,:：\s]+|^(?:名为|叫做|叫)\s*/u,'').trim();
}

