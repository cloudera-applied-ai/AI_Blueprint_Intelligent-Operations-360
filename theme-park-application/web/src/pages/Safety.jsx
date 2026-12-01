import { HeartPulse } from 'lucide-react'
import DomainShell from '../components/domain/DomainShell'
import IncidentQueue from '../components/incidents/IncidentQueue'
import SafetyHealthView from '../components/park360/SafetyHealthView'

/**
 * Safety: guest safety. Medical calls and lost children, environmental
 * exposure (water, air, noise, heat) and the safety-critical sensors on rides
 * and structures. Security events have their own page.
 */
export default function Safety() {
  return (
    <DomainShell domain="safety" title="Safety" icon={HeartPulse} path="/api/ops/safety"
      blurb="Medical calls, lost children, environmental exposure, heat and safety-critical sensors.">
      {({ data }) => (
        <div className="space-y-3">
          <IncidentQueue domain="safety" title="Safety incidents" compact showDomain={false} />
          <SafetyHealthView data={data} />
        </div>
      )}
    </DomainShell>
  )
}
