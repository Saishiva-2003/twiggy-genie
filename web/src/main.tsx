import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/anek-latin';
import './styles.css';
import { api, type User } from './api.ts';
import { AuthPage } from './Auth.tsx';
import { GroupPage } from './GroupPage.tsx';
import { Home } from './Home.tsx';

function App() {
  const group = /^\/g\/([\w-]+)$/.exec(location.pathname)?.[1];
  const [user, setUser] = useState<User | null | undefined>(undefined);
  useEffect(() => {
    if (!group) api<{ user: User }>('/me').then((r) => setUser(r.user), () => setUser(null));
  }, [group]);
  if (group) return <GroupPage code={group} />;
  if (user === undefined) return null;
  return user ? <Home user={user} onUser={setUser} /> : <AuthPage onUser={setUser} />;
}
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
