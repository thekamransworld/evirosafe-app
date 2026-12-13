import React from 'react';
import { INSPECTIONS_V2_ENABLED } from '../../lib/inspections/flag';
import { Inspections } from '../Inspections';
import { InspectionsProvider } from './InspectionsContext';
import { InspectionsScreen } from './InspectionsScreen';

/** The Inspections view: the numbered system once it is switched on (src/lib/inspections/flag.ts), the old screen until then. */
export const InspectionsRoute: React.FC = () => (
  INSPECTIONS_V2_ENABLED
    ? <InspectionsProvider><InspectionsScreen /></InspectionsProvider>
    : <Inspections />
);
