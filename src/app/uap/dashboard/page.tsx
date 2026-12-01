import DashboardView from '@/components/dashboard/DashboardView';

// profoundufo.com/dashboard: UAP collections and saved searches only.
export default function UfoDashboardPage() {
  return <DashboardView domains={['uap']} />;
}
