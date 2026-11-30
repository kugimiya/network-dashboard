import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './auth.js';
import { Layout } from './components/Layout.js';
import { Dashboard } from './pages/Dashboard.js';
import { Login } from './pages/Login.js';
import { MachineDetail } from './pages/MachineDetail.js';
import { MachineForm } from './pages/MachineForm.js';
import { Machines } from './pages/Machines.js';
import { ServiceDetail } from './pages/ServiceDetail.js';
import { ServiceForm } from './pages/ServiceForm.js';
import { Services } from './pages/Services.js';
import { Setup } from './pages/Setup.js';
import { StackDetail } from './pages/StackDetail.js';
import { StackForm } from './pages/StackForm.js';
import { Stacks } from './pages/Stacks.js';

function ProtectedLayout() {
  const { user, loading } = useAuth();

  if (loading) {
    return <div className="centered muted">Loading…</div>;
  }
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  return <Layout />;
}

export function App() {
  const { user, loading, needsSetup } = useAuth();

  return (
    <Routes>
      <Route
        path="/setup"
        element={
          loading ? (
            <div className="centered muted">Loading…</div>
          ) : needsSetup ? (
            <Setup />
          ) : (
            <Navigate to={user ? '/' : '/login'} replace />
          )
        }
      />
      <Route
        path="/login"
        element={
          loading ? (
            <div className="centered muted">Loading…</div>
          ) : needsSetup ? (
            <Navigate to="/setup" replace />
          ) : user ? (
            <Navigate to="/" replace />
          ) : (
            <Login />
          )
        }
      />
      <Route element={<ProtectedLayout />}>
        <Route index element={<Dashboard />} />
        <Route path="/services" element={<Services />} />
        <Route path="/machines" element={<Machines />} />
        <Route path="/machines/new" element={<MachineForm mode="create" />} />
        <Route path="/machines/:id" element={<MachineDetail />} />
        <Route path="/machines/:id/edit" element={<MachineForm mode="edit" />} />
        <Route path="/stacks" element={<Stacks />} />
        <Route path="/stacks/new" element={<StackForm mode="create" />} />
        <Route path="/stacks/:id" element={<StackDetail />} />
        <Route path="/stacks/:id/edit" element={<StackForm mode="edit" />} />
        <Route path="/services/new" element={<ServiceForm mode="create" />} />
        <Route path="/services/:id" element={<ServiceDetail />} />
        <Route path="/services/:id/edit" element={<ServiceForm mode="edit" />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
