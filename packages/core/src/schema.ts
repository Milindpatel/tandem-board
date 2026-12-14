import { z } from 'zod';
import { isTimestamp, NODE_ID_PATTERN } from './hlc.js';
import { isValidKey } from './fractional-index.js';

export const ENTITY_ID_PATTERN = /^[A-Za-z0-9_-]{6,40}$/;
export const CARD_COLORS = ['none', 'red', 'amber', 'green', 'blue', 'violet'] as const;
export const MAX_OPS_PER_BATCH = 100;

export const entityIdSchema = z.string().regex(ENTITY_ID_PATTERN, 'invalid entity id');
export const actorSchema = z.string().regex(NODE_ID_PATTERN, 'invalid actor id');
export const timestampSchema = z.string().refine(isTimestamp, 'invalid HLC timestamp');
export const positionSchema = z.string().refine(isValidKey, 'invalid position key');

const title = (max: number) =>
  z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(1, 'title must not be empty').max(max));

export const columnFieldsSchema = z
  .object({
    title: title(120),
    position: positionSchema,
    deleted: z.boolean(),
  })
  .partial()
  .strict()
  .refine((f) => Object.keys(f).length > 0, 'op must set at least one field');

export const cardFieldsSchema = z
  .object({
    columnId: entityIdSchema,
    title: title(280),
    description: z.string().max(5000),
    color: z.enum(CARD_COLORS),
    position: positionSchema,
    deleted: z.boolean(),
  })
  .partial()
  .strict()
  .refine((f) => Object.keys(f).length > 0, 'op must set at least one field');

const opBase = {
  opId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'invalid op id'),
  actor: actorSchema,
  ts: timestampSchema,
  id: entityIdSchema,
};

export const opSchema = z.discriminatedUnion('kind', [
  z.object({ ...opBase, kind: z.literal('column'), set: columnFieldsSchema }).strict(),
  z.object({ ...opBase, kind: z.literal('card'), set: cardFieldsSchema }).strict(),
]);

export type Op = z.infer<typeof opSchema>;
export type ColumnFields = Required<Extract<Op, { kind: 'column' }>['set']>;
export type CardFields = Required<Extract<Op, { kind: 'card' }>['set']>;
export type CardColor = (typeof CARD_COLORS)[number];
export type EntityKind = Op['kind'];
export type SeqOp = Op & { seq: number };

export const userSchema = z
  .object({
    name: z
      .string()
      .transform((s) => s.trim())
      .pipe(z.string().min(1).max(40)),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  })
  .strict();
export type PresenceUser = z.infer<typeof userSchema>;

// ---------------------------------------------------------------------------
// Wire protocol
// ---------------------------------------------------------------------------

export const clientMessageSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('hello'), actor: actorSchema, since: z.number().int().min(0), user: userSchema }).strict(),
  z.object({ t: z.literal('ops'), ops: z.array(opSchema).min(1).max(MAX_OPS_PER_BATCH) }).strict(),
  z.object({ t: z.literal('sync'), since: z.number().int().min(0) }).strict(),
  z.object({ t: z.literal('presence'), focus: entityIdSchema.nullable() }).strict(),
  z.object({ t: z.literal('ping') }).strict(),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

export interface Peer {
  clientId: string;
  actor: string;
  user: PresenceUser;
  focus: string | null;
}

export type ServerMessage =
  | { t: 'welcome'; clientId: string; head: number }
  | { t: 'snapshot'; seq: number; state: DocState }
  | { t: 'ops'; ops: SeqOp[] }
  | { t: 'ack'; opIds: string[] }
  | { t: 'presence'; peers: Peer[] }
  | { t: 'error'; code: ErrorCode; message: string; opIds?: string[] }
  | { t: 'pong' };

export type ErrorCode = 'bad_message' | 'not_ready' | 'actor_mismatch' | 'clock_drift' | 'rate_limited' | 'internal';

/** Serialised CRDT state: every field value together with the timestamp that wrote it. */
export interface EntityState {
  kind: EntityKind;
  id: string;
  fields: Record<string, unknown>;
  stamps: Record<string, string>;
}
export interface DocState {
  entities: EntityState[];
}
