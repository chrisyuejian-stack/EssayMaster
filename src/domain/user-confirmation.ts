/**
 * MCP 客户端转述的“用户原话”只能做形态校验，不能当作服务器已核实的人证。
 * 后台登录会话下的操作才是服务器可验证的人工路径。
 */

const PLACEHOLDER_CONFIRMATION_RE =
  /^(?:user_confirmation|confirmation|placeholder|todo|tbd|n\/?a|none|null|undefined|test|asdf|xxx+|lorem(?: ipsum)?|ok(?:ay)?|yes|y|待填|占位符?|原话|确认原话|她的原话|已确认|模型代填|ai确认)[.!。！]?$/i;

export type ConfirmationSource = 'client_relayed' | 'admin_session';

export interface RelayedConfirmationCheck {
  ok: boolean;
  text: string;
  reason?: string;
}

/** 拒绝空串、占位符与明显由客户端敷衍填写的确认，不声称已证明用户说过这句话。 */
export function validateRelayedUserConfirmation(raw: string | null | undefined): RelayedConfirmationCheck {
  const text = (raw ?? '').trim();
  if (!text) {
    return { ok: false, text, reason: '登记亲手改写须附 Jasmine 的原话（user_confirmation），不得由 AI 自行伪造 user 署名。' };
  }
  if (text.length > 2000) {
    return { ok: false, text, reason: 'user_confirmation 过长。' };
  }
  if (PLACEHOLDER_CONFIRMATION_RE.test(text) || /^[\p{P}\p{S}\s]+$/u.test(text) || /^(.)\1{3,}$/u.test(text)) {
    return { ok: false, text, reason: 'user_confirmation 不能是空话、占位符或参数名本身；请转录 Jasmine 的原话。服务器无法据此证明她确实说过这句话。' };
  }
  if (/^(?:作为\s*AI|我已确认|系统代填|自动确认)/i.test(text)) {
    return { ok: false, text, reason: 'user_confirmation 不能由模型自述代填；请转录 Jasmine 的原话。' };
  }
  return { ok: true, text };
}

export function confirmationBindingPayload(contentMd: string, confirmation: string): string {
  return `${contentMd.trim()}\n--\n${confirmation.trim()}`;
}
