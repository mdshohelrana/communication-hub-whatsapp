"use strict";

const { normalizeMemberUrn } = require("./voyager");

/**
 * Pure helpers for the outreach features (connection notes, InMail / Open
 * Profile). No live payload captured yet, so every extractor reads both
 * REST.li shapes LinkedIn serves (normalized `included[]` and inline
 * `elements[]`) and returns null for anything it can't find, never a guess.
 */

const NOTE_MAX = 300;

/** "urn:li:..." | "ACoAA..." | "https://www.linkedin.com/in/jane-doe/" | "jane-doe" */
function parseRecipient(input) {
  const s = String(input ?? "").trim();
  if (!s) return null;
  if (s.startsWith("urn:li:")) return { urn: normalizeMemberUrn(s) };
  const vanity = /linkedin\.com\/in\/([^/?#]+)/i.exec(s)?.[1];
  if (vanity) return { publicId: decodeURIComponent(vanity) };
  if (/^ACo[A-Za-z0-9_-]{10,}$/.test(s)) return { urn: normalizeMemberUrn(s) };
  return { publicId: s };
}

/** Depth-first search for the first value whose key matches `pred`. */
function findKey(obj, pred, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 8) return undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (pred(k, v)) return v;
    const hit = findKey(v, pred, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

const pool = (data) => [
  ...(Array.isArray(data?.included) ? data.included : []),
  ...(Array.isArray(data?.elements) ? data.elements : []),
  ...(Array.isArray(data?.data?.elements) ? data.data.elements : []),
  ...(data?.data && typeof data.data === "object" ? [data.data] : []),
];

function extractProfile(data) {
  const p = pool(data).find(
    (x) => /identity\.profile\.Profile$/.test(x?.$type ?? "") ||
      (String(x?.entityUrn ?? "").startsWith("urn:li:fsd_profile:") && "firstName" in x),
  );
  if (!p) return null;

  // memberRelationshipUnion is { connection: {...} } when 1st-degree, { noConnection: {...} } otherwise.
  const rel = findKey(data, (k, v) => k === "memberRelationshipUnion" && v && typeof v === "object");
  const connected = rel ? ("connection" in rel || "*connection" in rel) : null;
  const openProfile = findKey(data, (k, v) => /^(openProfile|openLink)$/i.test(k) && typeof v === "boolean");

  const name = [p.firstName, p.lastName].filter(Boolean).join(" ") || null;
  return {
    profileUrn: p.entityUrn,
    publicId: p.publicIdentifier ?? null,
    name,
    headline: p.headline ?? null,
    premium: typeof p.premium === "boolean" ? p.premium : null,
    connected,
    // null = LinkedIn didn't say; sending an InMail still works, it just may cost a credit.
    openProfile: openProfile ?? null,
  };
}

function extractInvitations(data) {
  const all = pool(data);
  const byUrn = new Map(all.filter((x) => x?.entityUrn).map((x) => [x.entityUrn, x]));

  const invites = Array.isArray(data?.elements) && data.elements.some((e) => e?.invitation)
    ? data.elements.map((e) => e.invitation).filter(Boolean)
    : all.filter(
        (x) => /relationships\.invitation\.Invitation$/.test(x?.$type ?? "") ||
          String(x?.entityUrn ?? "").startsWith("urn:li:fs_relInvitation:"),
      );

  const out = [];
  for (const inv of invites) {
    const urn = inv.entityUrn ?? null;
    const id = urn ? urn.split(":").pop() : null;
    if (!id || out.some((o) => o.invitationId === id)) continue;

    const from = (typeof inv.fromMember === "object" && inv.fromMember) || byUrn.get(inv["*fromMember"]) || {};
    const fromUrn = from.entityUrn ?? inv["*fromMember"] ?? null;
    out.push({
      invitationId: id,
      invitationUrn: urn,
      sharedSecret: inv.sharedSecret ?? null,
      note: inv.message ?? inv.customMessage ?? null,
      type: inv.invitationType ?? null,
      sentAt: inv.sentTime ?? null,
      from: {
        profileUrn: fromUrn ? normalizeMemberUrn(fromUrn) : null,
        publicId: from.publicIdentifier ?? null,
        name: [from.firstName, from.lastName].filter(Boolean).join(" ") || null,
        headline: from.occupation ?? from.headline ?? null,
      },
    });
  }
  return out;
}

module.exports = { NOTE_MAX, parseRecipient, findKey, extractProfile, extractInvitations };
