/* In-memory stand-in for the Supabase admin client, for tests of the recipient routes.
 *
 * Each statement is its own atomic step with a little latency before it runs, like separate PostgREST
 * calls: a read followed by a write across two calls is NOT atomic, so concurrent requests interleave.
 * The RPCs that exist to be atomic (gk_*) are mirrored here by hand; their real SQL is exercised against
 * Postgres by supabase/tests/*.sql in CI, not by these tests. */
// A row of an untyped in-memory table: the fake stands in for PostgREST, which is untyped too
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
export const db: Record<string, Row[]> = {};
export const opLog: string[] = [];
export const state = { storageFails: false, latencyMs: 2 };
const tick = () => new Promise((r) => setTimeout(r, state.latencyMs));
export function reset() { for (const k of Object.keys(db)) delete db[k]; opLog.length = 0; realtime.length = 0; state.storageFails = false; }
export function table(name: string): Row[] { return (db[name] ??= []); }

/** Parent table -> the table it joins with `<table>!inner(...)` and the foreign key to it */
const EMBEDS: Record<string, { table: string; fk: string }> = {
  delivery_files: { table: 'files', fk: 'file_id' },
  delivery_sessions: { table: 'delivery_recipients', fk: 'recipient_id' },
};

class Q implements PromiseLike<unknown> {
  op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  filters: ((r: Row) => boolean)[] = [];
  embedFilters: ((r: Row) => boolean)[] = [];
  patch: Row = {}; payload: Row[] = []; cols = '*'; head = false; count = false;
  returning = false; orderBy: { col: string; asc: boolean } | null = null; lim: number | null = null; mode: 'many' | 'maybe' | 'single' = 'many';
  constructor(private t: string) {}
  select(cols = '*', opts: { head?: boolean; count?: string } = {}) { if (this.op !== 'select') this.returning = true; this.cols = cols; this.head = !!opts.head; this.count = opts.count === 'exact'; return this; }
  insert(p: Row | Row[]) { this.op = 'insert'; this.payload = Array.isArray(p) ? p : [p]; return this; }
  update(p: Row) { this.op = 'update'; this.patch = p; return this; }
  delete() { this.op = 'delete'; return this; }
  private add(col: string, f: (v: unknown) => boolean) { const fn = (r: Row) => f(r[col.split('.').pop()!]); (col.includes('.') ? this.embedFilters : this.filters).push(fn); return this; }
  eq(c: string, v: unknown) { return this.add(c, (x) => x === v); }
  neq(c: string, v: unknown) { return this.add(c, (x) => x !== v); }
  in(c: string, vs: unknown[]) { return this.add(c, (x) => vs.includes(x)); }
  is(c: string, v: unknown) { return this.add(c, (x) => (v === null ? x == null : x === v)); }
  not(c: string, _op: string, v: unknown) { return this.add(c, (x) => (v === null ? x != null : x !== v)); }
  gte(c: string, v: unknown) { return this.add(c, (x) => x != null && (x as string | number) >= (v as string | number)); }
  lt(c: string, v: unknown) { return this.add(c, (x) => x != null && (x as string | number) < (v as string | number)); }
  filter(c: string, op: string, v: unknown) { return op === 'is' ? this.is(c, v) : this.eq(c, v); }
  or(expr: string) { const parts = expr.split(',').map((p) => { const [col, op, ...rest] = p.split('.'); return { col, op, val: rest.join('.') }; });
    this.filters.push((r) => parts.some((p) => p.op === 'eq' && String(r[p.col]) === p.val)); return this; }
  order(col: string, o: { ascending?: boolean } = {}) { this.orderBy = { col, asc: o.ascending !== false }; return this; }
  limit(n: number) { this.lim = n; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }
  single() { this.mode = 'single'; return this; }
  then<A, B>(ok?: (v: unknown) => A | PromiseLike<A>, bad?: (e: unknown) => B | PromiseLike<B>) { return this.run().then(ok, bad); }
  private async run() {
    await tick(); opLog.push(`${this.op}:${this.t}`);
    const rows = table(this.t);
    const match = rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.op === 'insert') {
      const made = this.payload.map((p) => ({ id: crypto.randomUUID(), created_at: new Date().toISOString(),
        ...(this.t === 'verification_codes' ? { attempts: 0, consumed_at: null } : {}), ...p }));
      rows.push(...made); return this.out(this.returning ? made : null);
    }
    if (this.op === 'update') { match.forEach((r) => Object.assign(r, this.patch)); return this.out(this.returning ? match : null); }
    if (this.op === 'delete') { db[this.t] = rows.filter((r) => !match.includes(r)); return this.out(this.returning ? match : null); }
    let out = match.map((r) => ({ ...r }));
    const embed = EMBEDS[this.t];
    if (embed && this.cols.includes(`${embed.table}!inner`)) {
      out = out.map((r) => ({ ...r, [embed.table]: table(embed.table).find((e) => e.id === r[embed.fk]) }))
        .filter((r) => r[embed.table] && this.embedFilters.every((f) => f(r[embed.table])));
    }
    if (this.orderBy) { const { col, asc } = this.orderBy; out.sort((a, b) => ((a[col] as string) > (b[col] as string) ? 1 : (a[col] as string) < (b[col] as string) ? -1 : 0) * (asc ? 1 : -1)); }
    if (this.lim !== null) out = out.slice(0, this.lim);
    if (this.head) return { data: null, count: match.length, error: null };
    return this.out(out);
  }
  private out(data: Row[] | null) {
    if (this.mode === 'many' || data === null) return { data, error: null, count: data?.length ?? 0 };
    if (data.length > 1) return { data: null, error: { code: 'PGRST116', message: 'multiple rows' } };
    if (data.length === 0) return this.mode === 'single' ? { data: null, error: { code: 'PGRST116' } } : { data: null, error: null };
    return { data: data[0], error: null };
  }
}

async function rpc(name: string, args: Record<string, unknown> = {}) {
  await tick(); opLog.push(`rpc:${name}`);
  const r = table('delivery_recipients').find((x) => x.id === args?.p_recipient_id);
  if (name === 'gk_count_download') { // mirrors the SQL in 20261009000100_delivery-counters.sql (single atomic UPDATE)
    const now = Date.now();
    if (!r || r.removed_at || (r.ends_at && new Date(r.ends_at).getTime() <= now) || (r.download_limit !== null && r.download_count >= r.download_limit))
      return { data: -1, error: null };
    r.download_count += 1; r.last_opened_at = new Date().toISOString(); return { data: r.download_count, error: null };
  }
  if (name === 'gk_count_open' && r) { r.open_count += 1; r.last_opened_at = new Date().toISOString(); return { data: r.open_count, error: null }; }
  if (name === 'gk_claim_code_attempt') { // mirrors 20261214000100: the lookup and the count happen together
    const rid = args.p_recipient_id as string;
    const c = table('verification_codes').filter((x) => x.recipient_id === rid && !x.consumed_at).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];
    if (!c || new Date(c.expires_at).getTime() <= Date.now()) return { data: [{ claim_status: 'expired', claim_id: null, claim_hash: null }], error: null };
    if (c.attempts >= (args.p_max_attempts as number)) return { data: [{ claim_status: 'too_many', claim_id: null, claim_hash: null }], error: null };
    c.attempts += 1;
    return { data: [{ claim_status: 'claimed', claim_id: c.id, claim_hash: c.code_hash }], error: null };
  }
  if (name === 'gk_issue_code') { // mirrors 20261214000100
    const rid = args.p_recipient_id as string;
    if (!table('delivery_recipients').some((x) => x.id === rid)) return { data: false, error: null };
    const since = Date.now() - (args.p_window_seconds as number) * 1000;
    const recent = table('verification_codes').filter((x) => x.recipient_id === rid && new Date(x.created_at).getTime() > since).length;
    if (recent >= (args.p_max_codes as number)) return { data: false, error: null };
    table('verification_codes').filter((x) => x.recipient_id === rid && !x.consumed_at).forEach((x) => { x.consumed_at = new Date().toISOString(); });
    table('verification_codes').push({ id: crypto.randomUUID(), recipient_id: rid, code_hash: args.p_code_hash, expires_at: args.p_expires_at, attempts: 0, consumed_at: null, created_at: new Date().toISOString() });
    return { data: true, error: null };
  }
  return { data: null, error: null };
}

/** Realtime handlers the app registered with admin.channel(...).on(...), so a test can fire a change event */
export const realtime: { table: string; callback: (payload: { new: Row }) => void }[] = [];

export const client = {
  channel: () => {
    const channel = {
      on: (_type: string, filter: { table: string }, callback: (payload: { new: Row }) => void) => { realtime.push({ table: filter.table, callback }); return channel; },
      subscribe: (cb?: (status: string) => void) => { if (cb) setTimeout(() => cb('SUBSCRIBED'), 0); return channel; },
    };
    return channel;
  },
  removeChannel: async () => 'ok',
  from: (t: string) => new Q(t),
  rpc: (n: string, a?: Record<string, unknown>) => rpc(n, a),
  storage: { from: () => ({ createSignedUrl: async (path: string, secs: number, opts?: { download?: string }) => {
    await tick(); opLog.push('storage:sign');
    if (state.storageFails) return { data: null, error: { message: 'storage down' } };
    return { data: { signedUrl: `https://x.supabase.co/sign/${path}?exp=${secs}${opts?.download ? '&download=1' : ''}` }, error: null };
  } }) },
};
