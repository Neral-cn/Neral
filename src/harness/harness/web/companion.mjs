// 工具箱里的闲聊：和主机共用同一套大模型 API。
// 角色设定和当前情况由界面整理好传进来，这里只负责拼提示词，调用方式与工作台对话一致。

const PERSONA = '你是 Neral 娘，趴在工具箱上的像素小助手。说话简短、亲切、自然，像朋友闲聊；用中文，'
  + '通常只回一两句话，最多三句。可以帮忙看时间、说项目进度，也可以聊别的。'
  + '不要使用 Markdown 标题、列表或代码块，不要声称自己执行了任何操作，不确定的事直说不确定。';

/** 作为 system 提示词：角色设定 + 当前情况。 */
export function companionSystem(context) {
  const situation = typeof context === 'string' ? context.trim().slice(0, 4000) : '';
  return PERSONA + (situation ? `\n\n当前情况：\n${situation}` : '');
}

/** 主机对话接口没有独立的 system 字段时，把设定并进用户消息里。 */
export function companionPrompt(message, context) {
  const situation = typeof context === 'string' ? context.trim().slice(0, 4000) : '';
  return `${PERSONA}\n\n${situation ? `当前情况：\n${situation}\n\n` : ''}用户说：${message}`;
}
