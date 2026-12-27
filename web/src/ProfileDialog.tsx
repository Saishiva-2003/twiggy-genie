import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type User } from './api.ts';
import { ProfileFields, readProfile } from './Auth.tsx';

interface Token { id: string; label: string; expires_at: string }
export function ProfileDialog({ user, onUser, onClose }: { user: User; onUser: (u: User | null) => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  const [tokens, setTokens] = useState<Token[]>([]);
  const [fresh, setFresh] = useState('');
  const load = () => { api<{ tokens: Token[] }>('/mcp-tokens').then((r) => setTokens(r.tokens), () => {}); };
  useEffect(() => { if (!ref.current?.open) ref.current?.showModal(); load(); }, []);
  const guard = async (fn: () => Promise<void>) => { setError(''); try { await fn(); } catch (e) { setError((e as Error).message); } };
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const body = readProfile(e.currentTarget);
    void guard(async () => { onUser((await api<{ user: User }>('/me', 'PUT', body)).user); onClose(); });
  };
  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby="pt">
      <form onSubmit={save}>
        <h2 id="pt">Your profile</h2>
        <ProfileFields user={user} />
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row"><button className="primary">Save changes</button><button type="button" className="ghost" onClick={onClose}>Close</button></div>
      </form>
      <section>
        <h3>Use Twiggy from another assistant</h3>
        <p className="muted">Create a token and paste it into Claude Desktop, Cursor or MCP Inspector. The endpoint is <code>{location.origin}/mcp</code>.</p>
        {fresh && <p className="token"><code>{fresh}</code><span>Copy it now. It won't be shown again.</span></p>}
        <ul className="tokens">{tokens.map((t) => <li key={t.id}><span>{t.label}, expires {new Date(t.expires_at).toLocaleDateString('en-IN')}</span><button className="link" onClick={() => void guard(async () => { await api(`/mcp-tokens/${t.id}`, 'DELETE'); load(); })}>Revoke</button></li>)}</ul>
        <div className="row">
          <button className="ghost" onClick={() => void guard(async () => { setFresh((await api<{ token: string }>('/mcp-tokens', 'POST', {})).token); load(); })}>Create MCP token</button>
          <button className="link" onClick={() => void guard(async () => { await api('/auth/logout', 'POST', {}); onUser(null); })}>Log out</button>
        </div>
      </section>
    </dialog>
  );
}
