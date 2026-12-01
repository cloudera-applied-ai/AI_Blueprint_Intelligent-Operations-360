import { Truck } from 'lucide-react'
import DomainShell from '../components/domain/DomainShell'
import SourcingView from '../components/park360/SourcingView'

/** Sourcing: demand and cover for merchandise, food and consumables. */
export default function Sourcing() {
  return (
    <DomainShell domain="sourcing" title="Sourcing" icon={Truck} path="/api/park360/sourcing" defaultPeriod="month"
      blurb="Item demand and cover for merchandise and F&B, weather-driven lines, outlets and consumables.">
      {({ data }) => <SourcingView data={data} />}
    </DomainShell>
  )
}
