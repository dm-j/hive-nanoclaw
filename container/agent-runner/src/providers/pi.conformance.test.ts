// Conformance for the Pi provider's runtime contract (registered through the production barrels).
import './index.js';
import '../provider-contracts/index.js';
import { piRuntimeContract } from '../provider-contracts/pi.js';
import { defineProviderConformance } from '../provider-contracts/testing/conformance.js';

defineProviderConformance('pi', piRuntimeContract);
