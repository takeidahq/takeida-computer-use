// Copyright 2026 The computer-use authors. Licensed under the Apache License, Version 2.0.

/** Every way a computer-use call can fail. Each has one plain-English message that says what to do next. */
export const ERROR_CODES = [
  'display_unreachable',
  'auth_failed',
  'extension_missing',
  'window_not_found',
  'window_gone',
  'window_not_viewable',
  'focus_lost',
  'coord_outside',
  'key_unknown',
  'text_unmappable',
  'invalid_action',
  'batch_too_long',
  'wait_too_long',
  'text_too_long',
  'capture_too_large',
  'paste_refused',
  'policy_denied',
  'timeout',
  'aborted',
  'x_error',
  'protocol_error',
  'closed',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export type ErrorDetails = Readonly<Record<string, unknown>>;

export class ComputerUseError extends Error {
  readonly code: ErrorCode;
  readonly details: ErrorDetails;

  constructor(code: ErrorCode, message: string, details: ErrorDetails = {}) {
    super(message);
    this.name = 'ComputerUseError';
    this.code = code;
    this.details = details;
  }

  toJSON(): { code: ErrorCode; message: string; details: ErrorDetails } {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export const isComputerUseError = (e: unknown): e is ComputerUseError => e instanceof ComputerUseError;

/** A failure that isn't ours (a bug, or something thrown by a caller's policy) as a typed error, never a raw throw. */
export function asComputerUseError(e: unknown): ComputerUseError {
  if (e instanceof ComputerUseError) return e;
  const message = e instanceof Error ? e.message : String(e);
  return new ComputerUseError('protocol_error', `Unexpected failure: ${message}`);
}
