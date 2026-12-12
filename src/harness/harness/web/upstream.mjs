// 运行和私有会话交给 Harness。项目、身份、上传与事件由共享项目服务提供。
export const runRoute = /^\/api\/v1\/projects\/[^/]+\/runs(?:\/|\?|$)/;
export const conversationRoute = /^\/api\/v1\/projects\/[^/]+\/conversation$/;
