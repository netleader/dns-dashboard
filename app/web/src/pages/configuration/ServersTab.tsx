import { useCallback, useEffect, useId, useState } from 'react';
import { Button, Card, CardHeader, Dot, ErrorNote, Skeleton, type Tone, cx } from '../../components/ui';
import { ApiError, type Overview, getJson, postJson, sendJson } from '../../lib/api';
import { t } from '../../lib/i18n';

const MAX_SERVERS = 4;
const INPUT =
  'w-full rounded-xl border border-line bg-white/[0.05] px-3 py-1.5 text-[13px] text-ink placeholder:text-ink-3 focus:border-ink-3 focus:outline-none';
const DEFAULT_COLORS = ['#199e70', '#9085e9', '#e9a385', '#e66767'];

/** `GET api/config` as far as this tab needs it (secrets arrive as `…Set` flags only). */
interface ServerDoc {
  id: string;
  name: string;
  url: string;
  username?: string;
  color: string;
  dnsAddress?: string;
  updateUrl?: string;
  updateContainer?: string;
  passwordSet: boolean;
  updateTokenSet: boolean;
}
interface SyncDoc {
  url: string;
  username?: string;
  passwordSet: boolean;
}
interface ConfigDoc {
  servers: ServerDoc[];
  sync?: SyncDoc;
  origin: string;
}
interface Problem {
  path: string;
  message: string;
}
type Method = 'adguard' | 'webhook' | 'docker';
type Json = Record<string, unknown>;
type TestState = { busy: boolean; ok?: boolean; text?: string };

const methodOf = (s: ServerDoc): Method => (s.updateContainer ? 'docker' : s.updateUrl ? 'webhook' : 'adguard');
const methodLabel = (m: Method) => t(`config.srv.method.${m}`);

/** The problems of a rejected save; anything else (network, server error) becomes one general message. */
function problemsOf(err: unknown): Problem[] {
  if (err instanceof ApiError) {
    const errors = (err.data as { errors?: unknown } | undefined)?.errors;
    if (Array.isArray(errors)) {
      return errors.filter((e): e is Problem => typeof e?.path === 'string' && typeof e?.message === 'string');
    }
    return [{ path: '', message: err.message }];
  }
  return [{ path: '', message: err instanceof Error ? err.message : String(err) }];
}

function Field({
  label,
  error,
  children,
}: {
  label: string;
  error?: string;
  children: (p: { id: string; invalid: boolean; describedBy?: string }) => React.ReactNode;
}) {
  const id = useId();
  const errorId = `${id}-error`;
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-[13px] font-medium text-ink-2">
        {label}
      </label>
      {children({ id, invalid: !!error, describedBy: error ? errorId : undefined })}
      {error && (
        <p id={errorId} className="mt-1 text-xs text-critical">
          {error}
        </p>
      )}
    </div>
  );
}

function TextInput({
  label,
  value,
  onChange,
  error,
  type = 'text',
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  error?: string;
  type?: string;
  placeholder?: string;
}) {
  return (
    <Field label={label} error={error}>
      {({ id, invalid, describedBy }) => (
        <input
          id={id}
          type={type}
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.value)}
          className={INPUT}
        />
      )}
    </Field>
  );
}

/** A write-only secret: empty with an "unchanged" hint while one is stored, plus a button to clear it. */
function SecretInput({
  label,
  value,
  onChange,
  stored,
  removed,
  onToggleRemoved,
  removeLabel,
  keepLabel,
  error,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  stored: boolean;
  removed: boolean;
  onToggleRemoved?: () => void;
  removeLabel?: string;
  keepLabel?: string;
  error?: string;
}) {
  return (
    <div>
      <TextInput
        label={label}
        type="password"
        value={value}
        onChange={onChange}
        error={error}
        placeholder={stored && !removed ? t('config.srv.unchanged') : undefined}
      />
      {stored && onToggleRemoved && (
        <div className="mt-1 flex items-center gap-2">
          <Button type="button" variant="ghost" onClick={onToggleRemoved}>
            {removed ? keepLabel : removeLabel}
          </Button>
          {removed && <span className="text-xs text-ink-3">{t('config.srv.willRemove')}</span>}
        </div>
      )}
    </div>
  );
}

function useConnectionTest() {
  const [state, setState] = useState<TestState>({ busy: false });
  const run = async (body: Json) => {
    setState({ busy: true });
    try {
      const res = await postJson<{ ok: boolean; version?: string; error?: string }>('api/config/test', body);
      setState({
        busy: false,
        ok: res.ok,
        text: res.ok
          ? res.version
            ? t('config.srv.testOkVersion', { version: res.version })
            : t('config.srv.testOk')
          : t('config.srv.testFailed', { error: res.error ?? '' }),
      });
    } catch (err) {
      setState({ busy: false, ok: false, text: t('config.srv.testFailed', { error: err instanceof Error ? err.message : String(err) }) });
    }
  };
  return [state, run] as const;
}

function TestResult({ state }: { state: TestState }) {
  if (!state.text) return null;
  return (
    <p role="status" className={cx('text-xs', state.ok ? 'text-good' : 'text-critical')}>
      {state.text}
    </p>
  );
}

/** Field errors of a save, keyed by the part of the path after `servers[i].` / `sync.`. */
function errorsFor(problems: Problem[], prefix: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of problems) {
    if (p.path.startsWith(prefix)) out[p.path.slice(prefix.length)] ??= p.message;
  }
  return out;
}

const generalMessages = (problems: Problem[], prefixes: string[]) =>
  problems.filter((p) => !prefixes.some((x) => p.path.startsWith(x))).map((p) => p.message);

function ServerEditor({
  server,
  saving,
  problems,
  onSave,
  onCancel,
}: {
  /** The server being edited, or undefined for a new one. */
  server?: ServerDoc;
  saving: boolean;
  /** Field errors by field name. */
  problems: Record<string, string>;
  onSave: (entry: Json) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(server?.name ?? '');
  const [url, setUrl] = useState(server?.url ?? '');
  const [username, setUsername] = useState(server?.username ?? '');
  const [password, setPassword] = useState('');
  const [removePassword, setRemovePassword] = useState(false);
  const [color, setColor] = useState(server?.color ?? '');
  const [dnsAddress, setDnsAddress] = useState(server?.dnsAddress ?? '');
  const [method, setMethod] = useState<Method>(server ? methodOf(server) : 'adguard');
  const [updateUrl, setUpdateUrl] = useState(server?.updateUrl ?? '');
  const [updateToken, setUpdateToken] = useState('');
  const [removeToken, setRemoveToken] = useState(false);
  const [container, setContainer] = useState(server?.updateContainer ?? '');
  const [test, runTest] = useConnectionTest();
  const methodId = useId();
  const original = server ? methodOf(server) : undefined;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const entry: Json = { name, url, color: color || undefined };
    // An existing field that was emptied is cleared with null; for a new server it is simply left out.
    const optional = (key: string, value: string, was: string | undefined) => {
      if (value !== '') entry[key] = value;
      else if (server && was) entry[key] = null;
    };
    optional('username', username, server?.username);
    optional('dnsAddress', dnsAddress, server?.dnsAddress);
    if (removePassword) entry.password = null;
    else if (password !== '') entry.password = password;
    // Only the fields of the chosen method are sent; the other method's fields are cleared.
    const stored: Record<string, boolean> = {
      updateUrl: !!server?.updateUrl,
      updateToken: !!server?.updateTokenSet,
      updateContainer: !!server?.updateContainer,
    };
    const clear = (key: string) => {
      if (stored[key]) entry[key] = null;
    };
    if (method === 'webhook') {
      entry.updateUrl = updateUrl;
      clear('updateContainer');
      if (removeToken && original === 'webhook') entry.updateToken = null;
      else if (updateToken !== '') entry.updateToken = updateToken;
    } else if (method === 'docker') {
      entry.updateContainer = container;
      clear('updateUrl');
      clear('updateToken');
    } else {
      clear('updateUrl');
      clear('updateToken');
      clear('updateContainer');
    }
    onSave(entry);
  };

  const checkConnection = () =>
    runTest({
      kind: 'adguard',
      url,
      ...(username !== '' ? { username } : {}),
      ...(password !== '' ? { password } : {}),
      ...(server && password === '' && !removePassword ? { serverId: server.id } : {}),
    });

  return (
    <form aria-label={server ? t('config.srv.editTitle') : t('config.srv.add')} onSubmit={submit} className="space-y-3 border-t border-line px-5 py-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <TextInput label={t('config.srv.name')} value={name} onChange={setName} error={problems.name} />
        <TextInput label={t('config.srv.url')} value={url} onChange={setUrl} error={problems.url} />
        <TextInput label={t('config.srv.username')} value={username} onChange={setUsername} error={problems.username} />
        <SecretInput
          label={t('config.srv.password')}
          value={password}
          onChange={setPassword}
          stored={!!server?.passwordSet}
          removed={removePassword}
          onToggleRemoved={() => setRemovePassword((v) => !v)}
          removeLabel={t('config.srv.removePassword')}
          keepLabel={t('config.srv.keepPassword')}
          error={problems.password}
        />
        <TextInput label={t('config.srv.color')} value={color} onChange={setColor} error={problems.color} placeholder={DEFAULT_COLORS[0]} />
        <TextInput label={t('config.srv.dnsAddress')} value={dnsAddress} onChange={setDnsAddress} error={problems.dnsAddress} />
        <div>
          <label htmlFor={methodId} className="mb-1 block text-[13px] font-medium text-ink-2">
            {t('config.srv.method')}
          </label>
          <select id={methodId} value={method} onChange={(e) => setMethod(e.target.value as Method)} className={INPUT}>
            {(['adguard', 'webhook', 'docker'] as const).map((m) => (
              <option key={m} value={m}>
                {methodLabel(m)}
              </option>
            ))}
          </select>
        </div>
        {method === 'webhook' && (
          <>
            <TextInput label={t('config.srv.webhookUrl')} value={updateUrl} onChange={setUpdateUrl} error={problems.updateUrl} />
            <SecretInput
              label={t('config.srv.webhookToken')}
              value={updateToken}
              onChange={setUpdateToken}
              stored={original === 'webhook' && !!server?.updateTokenSet}
              removed={removeToken}
              onToggleRemoved={() => setRemoveToken((v) => !v)}
              removeLabel={t('config.srv.removeToken')}
              keepLabel={t('config.srv.keepToken')}
              error={problems.updateToken}
            />
          </>
        )}
        {method === 'docker' && (
          <TextInput label={t('config.srv.container')} value={container} onChange={setContainer} error={problems.updateContainer} />
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" loading={saving}>
          {saving ? t('config.srv.saving') : t('config.srv.save')}
        </Button>
        <Button type="button" onClick={onCancel}>
          {t('config.srv.cancel')}
        </Button>
        <Button type="button" variant="ghost" loading={test.busy} onClick={checkConnection}>
          {test.busy ? t('config.srv.testing') : t('config.srv.test')}
        </Button>
        <TestResult state={test} />
      </div>
    </form>
  );
}

function SyncForm({
  doc,
  servers,
  saving,
  problems,
  onSave,
  onCancel,
}: {
  doc: ConfigDoc;
  servers: ServerDoc[];
  saving: boolean;
  problems: Record<string, string>;
  onSave: (body: Json) => void;
  onCancel: () => void;
}) {
  const [url, setUrl] = useState(doc.sync?.url ?? '');
  const [username, setUsername] = useState(doc.sync?.username ?? '');
  const [password, setPassword] = useState('');
  const [removePassword, setRemovePassword] = useState(false);
  const [origin, setOrigin] = useState(doc.origin);
  const [test, runTest] = useConnectionTest();
  const originId = useId();

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const body: Json = { origin };
    if (url !== '' || doc.sync) {
      const sync: Json = { url };
      if (username !== '') sync.username = username;
      else if (doc.sync?.username) sync.username = null;
      if (removePassword) sync.password = null;
      else if (password !== '') sync.password = password;
      body.sync = sync;
    }
    onSave(body);
  };

  const checkConnection = () =>
    runTest({
      kind: 'sync',
      url,
      ...(username !== '' ? { username } : {}),
      ...(password !== '' ? { password } : {}),
      ...(doc.sync?.passwordSet && password === '' && !removePassword ? { useStoredPassword: true } : {}),
    });

  return (
    <form aria-label={t('config.srv.syncTitle')} onSubmit={submit} className="space-y-3 border-t border-line px-5 py-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <TextInput label={t('config.srv.syncUrl')} value={url} onChange={setUrl} error={problems.url} />
        <TextInput label={t('config.srv.syncUsername')} value={username} onChange={setUsername} error={problems.username} />
        <SecretInput
          label={t('config.srv.syncPassword')}
          value={password}
          onChange={setPassword}
          stored={!!doc.sync?.passwordSet}
          removed={removePassword}
          onToggleRemoved={() => setRemovePassword((v) => !v)}
          removeLabel={t('config.srv.removePassword')}
          keepLabel={t('config.srv.keepPassword')}
          error={problems.password}
        />
      </div>
      <div className="max-w-xs">
        <label htmlFor={originId} className="mb-1 block text-[13px] font-medium text-ink-2">
          {t('config.srv.origin')}
        </label>
        <select id={originId} value={origin} onChange={(e) => setOrigin(e.target.value)} className={INPUT}>
          <option value="auto">{t('config.srv.originAuto')}</option>
          {servers.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" loading={saving}>
          {saving ? t('config.srv.saving') : t('config.srv.save')}
        </Button>
        <Button type="button" onClick={onCancel}>
          {t('config.srv.cancel')}
        </Button>
        <Button type="button" variant="ghost" loading={test.busy} onClick={checkConnection}>
          {test.busy ? t('config.srv.testing') : t('config.srv.test')}
        </Button>
        <TestResult state={test} />
      </div>
    </form>
  );
}

function syncStatusOf(configured: boolean, live: Overview['sync'] | undefined): { tone: Tone; label: string; textClass: string; error?: string } {
  if (!configured) return { tone: 'neutral', label: '', textClass: 'text-ink-3' };
  if (!live || !live.configured) return { tone: 'neutral', label: t('config.srv.syncConfigured'), textClass: 'text-ink-3' };
  if (!live.reachable) return { tone: 'critical', label: t('config.srv.syncUnreachable'), textClass: 'text-critical', error: live.error ?? undefined };
  if (live.running) return { tone: 'neutral', label: t('config.srv.syncRunning'), textClass: 'text-ink-2' };
  return { tone: 'good', label: t('config.srv.syncConnected'), textClass: 'text-good' };
}

export function ServersTab({ o }: { o?: Overview | null }) {
  const [doc, setDoc] = useState<ConfigDoc>();
  const [loadError, setLoadError] = useState<string>();
  /** `null`: no editor; `'new'`: adding; otherwise the id of the server being edited. */
  const [editing, setEditing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [editingSync, setEditingSync] = useState(false);
  const [deletingSync, setDeletingSync] = useState(false);
  const [saving, setSaving] = useState<'server' | 'sync' | 'delete' | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);
  /** Where the problems belong, to map `servers[i]` back to the form. */
  const [problemScope, setProblemScope] = useState<'server' | 'sync' | 'delete' | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    getJson<ConfigDoc>('api/config', ctl.signal).then(setDoc, (err: unknown) => {
      if (!ctl.signal.aborted) setLoadError(err instanceof Error ? err.message : String(err));
    });
    return () => ctl.abort();
  }, []);

  const patch = useCallback(async (scope: 'server' | 'sync' | 'delete', body: Json): Promise<boolean> => {
    setSaving(scope);
    setProblems([]);
    try {
      setDoc(await sendJson<ConfigDoc>('PATCH', 'api/config', body));
      return true;
    } catch (err) {
      setProblems(problemsOf(err));
      setProblemScope(scope);
      return false;
    } finally {
      setSaving(null);
    }
  }, []);

  if (loadError) return <ErrorNote>{t('config.srv.loadError', { error: loadError })}</ErrorNote>;
  if (!doc) return <Skeleton className="h-40" />;

  const servers = doc.servers;
  const editedServer = editing && editing !== 'new' ? servers.find((s) => s.id === editing) : undefined;

  const saveServer = async (entry: Json) => {
    // The complete list: other servers by id only (their stored secrets stay), the edited one with its changes.
    const list: Json[] = servers.map((s) => (s.id === editing ? { id: s.id, ...entry } : { id: s.id }));
    if (editing === 'new') list.push(entry);
    if (await patch('server', { servers: list })) setEditing(null);
  };

  const confirmDelete = async (id: string) => {
    if (await patch('delete', { servers: servers.filter((s) => s.id !== id).map((s) => ({ id: s.id })) })) setDeleting(null);
  };

  const saveSync = async (body: Json) => {
    if (await patch('sync', body)) setEditingSync(false);
  };

  const confirmDeleteSync = async () => {
    if (await patch('sync', { sync: null })) setDeletingSync(false);
  };

  const originLabel =
    doc.origin === 'auto' ? t('config.srv.originAuto') : (servers.find((s) => s.id === doc.origin)?.name ?? doc.origin);
  const syncStatus = syncStatusOf(!!doc.sync, o?.sync);
  const syncDetails = [
    ...(doc.sync?.username ? [t('config.srv.syncUser', { username: doc.sync.username })] : []),
    t('config.srv.syncOrigin', { origin: originLabel }),
  ];

  const index = editing === 'new' ? servers.length : servers.findIndex((s) => s.id === editing);
  const serverProblems = problemScope === 'server' ? errorsFor(problems, `servers[${index}].`) : {};
  const syncProblems = problemScope === 'sync' ? errorsFor(problems, 'sync.') : {};
  const general = [
    ...(problemScope === 'server' ? generalMessages(problems, [`servers[${index}].`]) : []),
    ...(problemScope === 'sync' ? generalMessages(problems, ['sync.']) : []),
    ...(problemScope === 'delete' ? problems.map((p) => p.message) : []),
  ];

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader
          title={t('config.srv.title')}
          subtitle={t('config.srv.subtitle')}
          right={
            <Button
              type="button"
              disabled={servers.length >= MAX_SERVERS}
              onClick={() => {
                if (servers.length >= MAX_SERVERS) return;
                setProblems([]);
                setDeleting(null);
                setEditing('new');
              }}
            >
              {t('config.srv.add')}
            </Button>
          }
        />
        <ul aria-label={t('config.tab.servers')} className="divide-y divide-line">
          {servers.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[14px] font-medium text-ink">
                  <span className="size-2.5 rounded-full" style={{ backgroundColor: s.color }} aria-hidden="true" />
                  {s.name}
                </div>
                <div className="truncate text-xs text-ink-3">
                  {s.url} · {t('config.srv.updateVia', { method: methodLabel(methodOf(s)) })}
                </div>
              </div>
              {deleting === s.id ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-ink-2">{t('config.srv.deleteAsk')}</span>
                  <Button type="button" variant="danger" loading={saving === 'delete'} onClick={() => confirmDelete(s.id)}>
                    {t('config.srv.confirm')}
                  </Button>
                  <Button type="button" onClick={() => setDeleting(null)}>
                    {t('config.srv.cancel')}
                  </Button>
                </div>
              ) : (
                <div className="flex gap-2">
                  <Button
                    type="button"
                    aria-label={t('config.srv.editBtn', { name: s.name })}
                    onClick={() => {
                      setProblems([]);
                      setDeleting(null);
                      setEditing(s.id);
                    }}
                  >
                    {t('config.srv.editBtn', { name: s.name })}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    aria-label={t('config.srv.deleteBtn', { name: s.name })}
                    onClick={() => {
                      setProblems([]);
                      setEditing(null);
                      setDeleting(s.id);
                    }}
                  >
                    {t('config.srv.deleteBtn', { name: s.name })}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
        {problemScope === 'delete' && general.length > 0 && (
          <ErrorNote>{t('config.srv.saveError', { error: general.join(' ') })}</ErrorNote>
        )}
        {editing && (editing === 'new' || editedServer) && (
          <ServerEditor
            key={editing}
            server={editedServer}
            saving={saving === 'server'}
            problems={serverProblems}
            onSave={saveServer}
            onCancel={() => {
              setEditing(null);
              setProblems([]);
            }}
          />
        )}
        {problemScope === 'server' && general.length > 0 && (
          <ErrorNote>{t('config.srv.saveError', { error: general.join(' ') })}</ErrorNote>
        )}
      </Card>
      <Card>
        <CardHeader title={t('config.srv.syncTitle')} />
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-[14px] font-medium text-ink">
              <Dot tone={syncStatus.tone} className="size-2.5" />
              <span className="truncate">{doc.sync ? doc.sync.url : t('config.srv.syncNotConfigured')}</span>
              {syncStatus.label && <span className={cx('text-xs font-normal', syncStatus.textClass)}>· {syncStatus.label}</span>}
            </div>
            <div className="truncate text-xs text-ink-3">{syncDetails.join(' · ')}</div>
            {syncStatus.error && <div className="truncate text-xs text-critical">{syncStatus.error}</div>}
          </div>
          {deletingSync ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-ink-2">{t('config.srv.syncDeleteAsk')}</span>
              <Button type="button" variant="danger" loading={saving === 'sync'} onClick={() => void confirmDeleteSync()}>
                {t('config.srv.syncConfirmDelete')}
              </Button>
              <Button type="button" onClick={() => setDeletingSync(false)}>
                {t('config.srv.cancel')}
              </Button>
            </div>
          ) : (
            <div className="flex gap-2">
              <Button
                type="button"
                onClick={() => {
                  setProblems([]);
                  setDeletingSync(false);
                  setEditingSync(true);
                }}
              >
                {doc.sync ? t('config.srv.syncEditBtn') : t('config.srv.syncConfigureBtn')}
              </Button>
              {doc.sync && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setProblems([]);
                    setEditingSync(false);
                    setDeletingSync(true);
                  }}
                >
                  {t('config.srv.removeSync')}
                </Button>
              )}
            </div>
          )}
        </div>
        {editingSync && (
          <SyncForm
            doc={doc}
            servers={servers}
            saving={saving === 'sync'}
            problems={syncProblems}
            onSave={saveSync}
            onCancel={() => {
              setEditingSync(false);
              setProblems([]);
            }}
          />
        )}
        {problemScope === 'sync' && general.length > 0 && (
          <ErrorNote>{t('config.srv.saveError', { error: general.join(' ') })}</ErrorNote>
        )}
      </Card>
    </div>
  );
}
