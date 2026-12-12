import { ProtocolError } from "./protocol.mjs";

export function networkInvitation(link) {
  const url = URL.parse(link);
  const encoded = url?.searchParams.get("transport");
  if (url?.protocol !== "neral:" || url.hostname !== "invite" || !encoded ||
      encoded.length > 18000 || !/^[a-zA-Z0-9_-]+$/.test(encoded)) {
    throw new ProtocolError("INVITE_INVALID");
  }
  try {
    const ticket = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return { ...ticket, invite: url.searchParams.get("code") };
  } catch {
    throw new ProtocolError("INVITE_INVALID");
  }
}

export function invitationLink(hostId, invitation) {
  const { invite, ...ticket } = invitation;
  const params = new URLSearchParams({
    host: hostId, code: invite, transport: Buffer.from(JSON.stringify(ticket)).toString("base64url"),
  });
  return "neral://invite?" + params;
}
