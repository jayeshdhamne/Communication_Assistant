// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useLocalRuntime,
  type ChatModelAdapter,
} from '@assistant-ui/react';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { useCallback, useEffect, useMemo, useState } from 'react';

interface Receptionist {
  instance_guid: string;
  template_guid: string;
  name: string;
  telnyx_assistant_id: string;
  status: string;
  active: boolean;
}

interface ChangeItem {
  change_guid: string;
  instance_guid: string;
  field: string;
  greeting: string | null;
  status: string;
}

interface OutboundItem {
  request_guid: string;
  instance_guid: string;
  test_caller_id: string;
  reason: string;
  status: string;
  call_guid: string | null;
}

interface CallItem {
  call_guid: string;
  instance_guid: string;
  started_at: string;
  duration_seconds: number;
  direction: string;
  outcome: string;
  cost_usd: number;
}

interface TestCallerItem {
  test_caller_id: string;
  label: string;
  phone_number: string;
}

const SESSION_IDLE_TIMEOUT_MS = 8 * 60 * 60 * 1000;
const ACTIVITY_STORAGE_KEY = 'sow4_last_activity_at';

class ApiHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function apiJson<T>(url: string, token: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & { title?: string; type?: string };
  if (!res.ok) {
    throw new ApiHttpError(res.status, data?.title ? `${data.type}: ${data.title}` : `HTTP ${res.status}`);
  }
  return data;
}

function WorkshopChat(props: { token: string; onAfterTurn: () => void; onError: (msg: string) => void; onUnauthorized: () => void }) {
  const adapter: ChatModelAdapter = useMemo(
    () => ({
      async run({ messages }) {
        const mapped = messages.map((m) => ({
          role: m.role,
          content: m.content
            .filter((part) => part.type === 'text')
            .map((part) => ('text' in part ? part.text : ''))
            .join('\n'),
        }));

        try {
          const data = await apiJson<{ reply: string }>('/api/chat', props.token, {
            method: 'POST',
            body: JSON.stringify({ messages: mapped }),
          });

          props.onAfterTurn();
          return {
            content: [{ type: 'text', text: data.reply || '(empty response)' }],
          };
        } catch (err) {
          if (err instanceof ApiHttpError && err.status === 401) {
            props.onUnauthorized();
          }
          const message = (err as Error).message || 'Chat request failed.';
          props.onError(message);
          return {
            content: [{ type: 'text', text: `Error: ${message}` }],
          };
        }
      },
    }),
    [props.token, props.onAfterTurn, props.onError, props.onUnauthorized],
  );

  const runtime = useLocalRuntime(adapter);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="aui-thread">
        <ThreadPrimitive.Viewport className="aui-viewport">
          <ThreadPrimitive.Empty>
            <div className="aui-msg-assistant">
              Welcome to the Communication Assistant Workshop. Ask me to create a receptionist from a registered Template, propose a greeting or knowledge change, request an outbound call to a test caller, or list calls.
            </div>
          </ThreadPrimitive.Empty>
          <ThreadPrimitive.Messages
            components={{
              UserMessage: () => (
                <div className="aui-msg-user">
                  <MessagePrimitive.Content />
                </div>
              ),
              AssistantMessage: () => (
                <div className="aui-msg-assistant">
                  <MessagePrimitive.Content />
                </div>
              ),
            }}
          />
        </ThreadPrimitive.Viewport>
        <ComposerPrimitive.Root className="aui-composer">
          <ComposerPrimitive.Input
            className="aui-composer-input"
            placeholder="Type an instruction for the Workshop AI (never enter API keys here)..."
          />
          <ComposerPrimitive.Send asChild>
            <button type="submit">Send</button>
          </ComposerPrimitive.Send>
        </ComposerPrimitive.Root>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

export default function App() {
  const [supabase, setSupabase] = useState<SupabaseClient | null>(null);
  const [token, setToken] = useState<string>('');
  const [ownerEmail, setOwnerEmail] = useState<string>('');
  const [emailInput, setEmailInput] = useState<string>('');
  const [passwordInput, setPasswordInput] = useState<string>('');
  const [authError, setAuthError] = useState<string>('');

  const [telnyxKey, setTelnyxKey] = useState<string>('');
  const [telnyxPubKey, setTelnyxPubKey] = useState<string>('');
  const [telnyxNumber, setTelnyxNumber] = useState<string>('');
  const [telnyxMsg, setTelnyxMsg] = useState<string>('');

  const [callerLabel, setCallerLabel] = useState<string>('');
  const [callerPhone, setCallerPhone] = useState<string>('');
  const [testCallers, setTestCallers] = useState<TestCallerItem[]>([]);

  const [templateJsonText, setTemplateJsonText] = useState<string>('');
  const [registeredTemplateGuid, setRegisteredTemplateGuid] = useState<string>('');

  const [receptionists, setReceptionists] = useState<Receptionist[]>([]);
  const [changes, setChanges] = useState<ChangeItem[]>([]);
  const [outboundRequests, setOutboundRequests] = useState<OutboundItem[]>([]);
  const [calls, setCalls] = useState<CallItem[]>([]);
  const [actionMsg, setActionMsg] = useState<string>('');
  const [actionIsError, setActionIsError] = useState<boolean>(false);
  const [busyGuid, setBusyGuid] = useState<string | null>(null);

  const expireSession = useCallback(
    async (reason = 'Session expired. Please sign in again.') => {
      sessionStorage.removeItem(ACTIVITY_STORAGE_KEY);
      if (supabase) {
        await supabase.auth.signOut().catch(() => {});
      }
      setToken('');
      setOwnerEmail('');
      setAuthError(reason);
    },
    [supabase],
  );

  useEffect(() => {
    let active = true;
    let subscription: { unsubscribe: () => void } | null = null;

    void fetch('/v1/config/public')
      .then((r) => r.json())
      .then((cfg: { supabase_url?: string; supabase_anon_key?: string }) => {
        if (!active || !cfg.supabase_url || !cfg.supabase_anon_key) return;
        const client = createClient(cfg.supabase_url, cfg.supabase_anon_key, {
          auth: {
            storage: window.sessionStorage,
            persistSession: true,
            autoRefreshToken: true,
          },
        });
        setSupabase(client);

        const lastActivity = Number(sessionStorage.getItem(ACTIVITY_STORAGE_KEY) || '0');
        const isTimedOut = lastActivity > 0 && Date.now() - lastActivity > SESSION_IDLE_TIMEOUT_MS;

        void client.auth.getSession().then(async ({ data }) => {
          if (!active) return;
          if (data.session && !isTimedOut) {
            sessionStorage.setItem(ACTIVITY_STORAGE_KEY, String(Date.now()));
            setToken(data.session.access_token);
            setOwnerEmail(data.session.user.email ?? '');
          } else if (data.session && isTimedOut) {
            await client.auth.signOut().catch(() => {});
            sessionStorage.removeItem(ACTIVITY_STORAGE_KEY);
            setAuthError('Session timed out after inactivity. Please sign in again.');
          }
        });

        const { data: listener } = client.auth.onAuthStateChange((_event, session) => {
          if (!active) return;
          if (session) {
            setToken(session.access_token);
            setOwnerEmail(session.user.email ?? '');
          } else {
            setToken('');
            setOwnerEmail('');
          }
        });
        subscription = listener.subscription;
      })
      .catch(() => {});

    return () => {
      active = false;
      subscription?.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!token) return;
    const touchActivity = () => {
      const last = Number(sessionStorage.getItem(ACTIVITY_STORAGE_KEY) || '0');
      if (last > 0 && Date.now() - last > SESSION_IDLE_TIMEOUT_MS) {
        void expireSession('Session timed out after 8 hours of inactivity. Please sign in again.');
        return;
      }
      sessionStorage.setItem(ACTIVITY_STORAGE_KEY, String(Date.now()));
    };

    touchActivity();
    const interval = window.setInterval(() => {
      const last = Number(sessionStorage.getItem(ACTIVITY_STORAGE_KEY) || '0');
      if (last > 0 && Date.now() - last > SESSION_IDLE_TIMEOUT_MS) {
        void expireSession('Session timed out after 8 hours of inactivity. Please sign in again.');
      }
    }, 30_000);

    window.addEventListener('click', touchActivity);
    window.addEventListener('keydown', touchActivity);
    window.addEventListener('focus', touchActivity);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('click', touchActivity);
      window.removeEventListener('keydown', touchActivity);
      window.removeEventListener('focus', touchActivity);
    };
  }, [token, expireSession]);

  const refreshAll = useCallback(async (manual = false) => {
    if (!token) return;
    const last = Number(sessionStorage.getItem(ACTIVITY_STORAGE_KEY) || '0');
    if (last > 0 && Date.now() - last > SESSION_IDLE_TIMEOUT_MS) {
      await expireSession('Session timed out after 8 hours of inactivity. Please sign in again.');
      return;
    }
    try {
      const [recRes, chgRes, outRes, callRes, tcRes] = await Promise.all([
        apiJson<{ receptionists: Receptionist[] }>('/v1/receptionists', token),
        apiJson<{ changes: ChangeItem[] }>('/v1/changes', token),
        apiJson<{ requests: OutboundItem[] }>('/v1/outbound-calls', token),
        apiJson<{ calls: CallItem[] }>('/v1/calls', token),
        apiJson<{ test_callers: TestCallerItem[] }>('/v1/test-callers', token),
      ]);
      setReceptionists(recRes.receptionists);
      setChanges(chgRes.changes);
      setOutboundRequests(outRes.requests);
      setCalls(callRes.calls);
      setTestCallers(tcRes.test_callers);
      if (manual) {
        setActionIsError(false);
        setActionMsg(`Refreshed at ${new Date().toLocaleTimeString()}`);
      }
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        await expireSession('Session expired. Please sign in again.');
        return;
      }
      setActionIsError(true);
      setActionMsg((err as Error).message);
    }
  }, [token, expireSession]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    if (!supabase) {
      setAuthError('Supabase public config is missing on server.');
      return;
    }
    const { data, error } = await supabase.auth.signInWithPassword({
      email: emailInput,
      password: passwordInput,
    });
    if (error || !data.session) {
      setAuthError(error?.message ?? 'Sign-in failed.');
      return;
    }
    sessionStorage.setItem(ACTIVITY_STORAGE_KEY, String(Date.now()));
    setToken(data.session.access_token);
    setOwnerEmail(data.session.user.email ?? '');
  };

  const handleSignOut = async () => {
    sessionStorage.removeItem(ACTIVITY_STORAGE_KEY);
    if (supabase) await supabase.auth.signOut();
    setToken('');
    setOwnerEmail('');
  };

  const handleActionError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiHttpError && err.status === 401) {
        void expireSession('Session expired. Please sign in again.');
        return;
      }
      setActionIsError(true);
      setActionMsg((err as Error).message);
    },
    [expireSession],
  );

  const handleConnectTelnyx = async (e: React.FormEvent) => {
    e.preventDefault();
    setTelnyxMsg('');
    try {
      const res = await apiJson<{ updated_at: string }>('/v1/telnyx/connect', token, {
        method: 'POST',
        body: JSON.stringify({
          telnyx_api_key: telnyxKey,
          telnyx_public_key: telnyxPubKey || undefined,
          phone_number: telnyxNumber || undefined,
        }),
      });
      setTelnyxKey('');
      setTelnyxMsg(`Telnyx connected at ${res.updated_at}`);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 401) {
        void expireSession('Session expired. Please sign in again.');
        return;
      }
      setTelnyxMsg((err as Error).message);
    }
  };

  const handleAddTestCaller = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiJson('/v1/test-callers', token, {
        method: 'POST',
        body: JSON.stringify({
          label: callerLabel,
          phone_number: callerPhone,
          agreed_in_writing: true,
        }),
      });
      setCallerLabel('');
      setCallerPhone('');
      await refreshAll();
    } catch (err) {
      handleActionError(err);
    }
  };

  const handleRegisterTemplate = async () => {
    setActionMsg('');
    try {
      const parsed = JSON.parse(templateJsonText);
      const rec = await apiJson<{ guid: string }>('/v1/templates/register', token, {
        method: 'POST',
        body: JSON.stringify({ template: parsed }),
      });
      setRegisteredTemplateGuid(rec.guid);
      setActionIsError(false);
      setActionMsg(`Template registered: ${rec.guid}`);
    } catch (err) {
      handleActionError(err);
    }
  };

  const handleApproveChange = async (changeGuid: string) => {
    if (busyGuid) return;
    setBusyGuid(changeGuid);
    setActionMsg('');
    try {
      await apiJson(`/v1/changes/${changeGuid}/approve`, token, {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
      });
      setActionIsError(false);
      setActionMsg(`Change ${changeGuid} approved and live.`);
      await refreshAll();
    } catch (err) {
      handleActionError(err);
    } finally {
      setBusyGuid(null);
    }
  };

  const handleRejectChange = async (changeGuid: string) => {
    if (busyGuid) return;
    setBusyGuid(changeGuid);
    setActionMsg('');
    try {
      await apiJson(`/v1/changes/${changeGuid}/reject`, token, { method: 'POST' });
      setActionIsError(false);
      setActionMsg(`Change ${changeGuid} rejected.`);
      await refreshAll();
    } catch (err) {
      handleActionError(err);
    } finally {
      setBusyGuid(null);
    }
  };

  const handleApproveOutbound = async (requestGuid: string) => {
    if (busyGuid) return;
    setBusyGuid(requestGuid);
    setActionMsg('');
    try {
      const res = await apiJson<{ call_guid: string }>(`/v1/outbound-calls/${requestGuid}/approve`, token, {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
      });
      setActionIsError(false);
      setActionMsg(`Outbound call placed: ${res.call_guid}`);
      await refreshAll();
    } catch (err) {
      handleActionError(err);
    } finally {
      setBusyGuid(null);
    }
  };

  return (
    <>
      <div className="topbar">
        <h1>Lotus AI Works — Communication Assistant Workshop</h1>
        {token ? (
          <div className="row">
            <span className="mono">{ownerEmail}</span>
            <button className="secondary" onClick={() => void refreshAll(true)}>Refresh</button>
            <button className="secondary" onClick={handleSignOut}>Sign out</button>
          </div>
        ) : null}
      </div>

      {!token ? (
        <div style={{ maxWidth: 380, margin: '64px auto' }} className="card">
          <h2>Owner Sign-In</h2>
          <form onSubmit={handleSignIn}>
            <div className="field">
              <label>Email</label>
              <input value={emailInput} onChange={(e) => setEmailInput(e.target.value)} required />
            </div>
            <div className="field">
              <label>Password</label>
              <input type="password" value={passwordInput} onChange={(e) => setPasswordInput(e.target.value)} required />
            </div>
            {authError ? <p className="status-err">{authError}</p> : null}
            <button type="submit">Sign In</button>
          </form>
        </div>
      ) : (
        <div className="layout">
          <div className="sidebar">
            {actionMsg ? <div className={`card ${actionIsError ? 'status-err' : 'status-ok'}`}>{actionMsg}</div> : null}

            <div className="card">
              <h2>1. Connect Telnyx (Owner Form)</h2>
              <form onSubmit={handleConnectTelnyx}>
                <div className="field">
                  <label>Telnyx API Key (stored in secret store, never in chat)</label>
                  <input type="password" value={telnyxKey} onChange={(e) => setTelnyxKey(e.target.value)} required />
                </div>
                <div className="field">
                  <label>Telnyx Public Key (Base64 Ed25519)</label>
                  <input value={telnyxPubKey} onChange={(e) => setTelnyxPubKey(e.target.value)} />
                </div>
                <div className="field">
                  <label>Test Phone Number (E.164, e.g. +1...)</label>
                  <input value={telnyxNumber} onChange={(e) => setTelnyxNumber(e.target.value)} />
                </div>
                <button type="submit">Save Telnyx Credentials</button>
                {telnyxMsg ? <p className="status-ok">{telnyxMsg}</p> : null}
              </form>
            </div>

            <div className="card">
              <h2>2. Register Receptionist Template</h2>
              <div className="field">
                <label>Upload JSON or paste Template JSON</label>
                <input
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) {
                      void file.text().then(setTemplateJsonText);
                    }
                  }}
                />
                <textarea
                  rows={4}
                  value={templateJsonText}
                  onChange={(e) => setTemplateJsonText(e.target.value)}
                  placeholder="Paste lotus-front-desk.receptionist-template.json..."
                />
              </div>
              <button type="button" onClick={handleRegisterTemplate}>Register Template</button>
              {registeredTemplateGuid ? <p className="mono">Template GUID: {registeredTemplateGuid}</p> : null}
            </div>

            <div className="card">
              <h2>3. Agreed Test Callers</h2>
              <form onSubmit={handleAddTestCaller}>
                <div className="row">
                  <input placeholder="Label (e.g. Caller 1)" value={callerLabel} onChange={(e) => setCallerLabel(e.target.value)} required />
                  <input placeholder="+1..." value={callerPhone} onChange={(e) => setCallerPhone(e.target.value)} required />
                </div>
                <button style={{ marginTop: 8 }} type="submit">Add Test Caller</button>
              </form>
              {testCallers.map((tc) => (
                <div key={tc.test_caller_id} className="item">
                  <strong>{tc.label}</strong> ({tc.phone_number})<br />
                  <span className="mono">{tc.test_caller_id}</span>
                </div>
              ))}
            </div>

            <div className="card">
              <h2>4. Owner Approvals (Human-Only)</h2>
              {changes.filter((c) => c.status === 'pending').map((c) => (
                <div key={c.change_guid} className="item">
                  <strong>Change ({c.field})</strong><br />
                  {c.greeting ? <div>Greeting: {c.greeting}</div> : <div>Knowledge update</div>}
                  <div className="row" style={{ marginTop: 8 }}>
                    <button className="ok" disabled={busyGuid !== null} onClick={() => handleApproveChange(c.change_guid)}>
                      {busyGuid === c.change_guid ? 'Approving...' : 'Approve'}
                    </button>
                    <button className="danger" disabled={busyGuid !== null} onClick={() => handleRejectChange(c.change_guid)}>
                      Reject
                    </button>
                  </div>
                </div>
              ))}
              {outboundRequests.filter((r) => r.status === 'pending').map((r) => (
                <div key={r.request_guid} className="item">
                  <strong>Outbound Call Request</strong><br />
                  Reason: {r.reason}<br />
                  <span className="mono">Caller: {r.test_caller_id}</span>
                  <div className="row" style={{ marginTop: 8 }}>
                    <button className="ok" disabled={busyGuid !== null} onClick={() => handleApproveOutbound(r.request_guid)}>
                      {busyGuid === r.request_guid ? 'Placing...' : 'Approve Outbound Call'}
                    </button>
                  </div>
                </div>
              ))}
              {changes.filter((c) => c.status === 'pending').length === 0 &&
              outboundRequests.filter((r) => r.status === 'pending').length === 0 ? (
                <p style={{ fontSize: 12, color: 'var(--muted)' }}>No pending approvals.</p>
              ) : null}
            </div>

            <div className="card">
              <h2>5. Receptionists ({receptionists.length}) & Calls ({calls.length})</h2>
              {receptionists.map((r) => (
                <div key={r.instance_guid} className="item">
                  <strong>{r.name}</strong> [{r.status}]<br />
                  <span className="mono">Instance: {r.instance_guid}</span><br />
                  <span className="mono">Assistant: {r.telnyx_assistant_id}</span>
                </div>
              ))}
              {calls.slice(0, 10).map((c) => (
                <div key={c.call_guid} className="item">
                  <strong>{c.direction}</strong> · {c.outcome} · {c.duration_seconds}s · ${c.cost_usd.toFixed(4)}<br />
                  <span className="mono">{c.call_guid}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="chat-panel">
            <div className="chat-header">Workshop Conversation (assistant-ui · LiteLLM standard)</div>
            <WorkshopChat
              token={token}
              onAfterTurn={() => void refreshAll(false)}
              onError={(msg) => {
                setActionIsError(true);
                setActionMsg(msg);
              }}
              onUnauthorized={() => void expireSession('Session expired. Please sign in again.')}
            />
          </div>
        </div>
      )}
    </>
  );
}
