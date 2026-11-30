import { NavLink, Outlet } from 'react-router-dom';
import { useAuth } from '../auth.js';
import { useLiveEvents } from '../hooks/useLiveEvents.js';

export function Layout() {
  useLiveEvents();
  const { user, logout } = useAuth();

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">◆</span> Network <strong>Dashboard</strong>
        </div>
        <nav className="nav">
          <NavLink to="/" end>
            Dashboard
          </NavLink>
          <NavLink to="/services">Services</NavLink>
          <NavLink to="/stacks">Stacks</NavLink>
          <NavLink to="/machines">Machines</NavLink>
          <NavLink to="/services/new">Add service</NavLink>
        </nav>
        <div className="user-menu">
          <span className="muted">{user?.username}</span>
          <button className="button ghost small" onClick={() => void logout()}>
            Log out
          </button>
        </div>
      </header>
      <main className="page">
        <Outlet />
      </main>
    </div>
  );
}
