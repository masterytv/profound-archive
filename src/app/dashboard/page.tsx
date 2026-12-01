import DashboardView from '@/components/dashboard/DashboardView';
import { getSiteConfig } from '@/lib/site/sites';

// projectprofound.org/dashboard. Once the UFO site is live, UAP collections
// and searches live on profoundufo.com/dashboard (src/app/uap/dashboard).
export default function DashboardPage() {
  return <DashboardView domains={getSiteConfig().ufoLive ? ['nde'] : ['nde', 'uap']} />;
}
