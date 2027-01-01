import { z } from "zod";
import { appointment, grant, submission } from "../interchat/contract";
import { withinLimit } from "./authority";
import { identifier, label, type Evidence } from "./types";

/**
 * The host obtains these independently of the public submission. The three
 * revisions name distinct decisions. None doubles as a bearer credential.
 */
export const protectedAttempt = z
  .strictObject({
    submission,
    grant,
    appointment,
    deliveryId: identifier,
    attemptId: identifier,
    hostGeneration: identifier,
    transportRevision: label,
  })
  .refine((value) => {
    const { submission: message, grant: issuer, appointment: owner } = value;
    const { recipient } = owner;
    return (
      new Set([message.requestId, value.deliveryId, value.attemptId]).size === 3 &&
      issuer.actions.includes("submit") &&
      issuer.scope === message.scope &&
      issuer.area === message.area &&
      recipient.area === message.area &&
      recipient.app === "codex" &&
      (issuer.principal.kind !== "chat" || issuer.principal.holder !== recipient.holder) &&
      message.expiresAtMs <= issuer.expiresAtMs &&
      withinLimit(message.body, issuer.maxBodyBytes)
    );
  });

export type ProtectedAttempt = z.infer<typeof protectedAttempt>;
export type StoredAttempt = { attempt: ProtectedAttempt; evidence: Evidence };

export function deliveryLink(attempt: ProtectedAttempt) {
  return {
    projectId: attempt.grant.projectId,
    requestId: attempt.submission.requestId,
    deliveryId: attempt.deliveryId,
    attemptId: attempt.attemptId,
  };
}
export type DeliveryLink = ReturnType<typeof deliveryLink>;

/** A prior reservation can be reconciled on a new host under a new explicit permit. */
export const dispatchPermit = z.strictObject({
  action: z.enum(["dispatch", "reconcile"]),
  attempt: protectedAttempt,
  generation: identifier,
  revision: label,
  expiresAtMs: z.int().positive(),
  maxOutputBytes: z.int().positive(),
});
export type DispatchPermit = z.infer<typeof dispatchPermit>;

/** Send the exact text. Authority, grants and controller configuration stay private. */
export function interchatEnvelope(attempt: ProtectedAttempt) {
  const { grant: issuer, submission: message, appointment: owner } = attempt;
  return JSON.stringify({
    version: 2,
    ...deliveryLink(attempt),
    sender: issuer.principal,
    recipient: owner.recipient,
    revision: owner.revision,
    scope: message.scope,
    sourceRef: message.sourceRef,
    expiresAtMs: message.expiresAtMs,
    body: message.body,
  });
}
