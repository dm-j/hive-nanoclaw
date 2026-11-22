/**
 * Task-wake module: the host's end of "a due task speaks in the conversation it was created in". See forward.ts.
 */
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { handleTaskForward } from './forward.js';

registerDeliveryAction(
  'task_forward',
  handleTaskForward,
  unguarded(
    'writes one turn into a session of the SAME agent group that the task itself named when it was created; the caller must be a task session, the origin must be an active conversation, prompt capped; the row id makes it idempotent',
  ),
);
