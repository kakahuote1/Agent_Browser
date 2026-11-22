export const restrictions = {
  'workflow.file_picker': {
    entry: 'workflow / click',
    reason: 'This control would open a file picker.',
    next: 'Ask for approval and the file to use with upload, or ask the user to handle the picker.',
  },
  'workflow.popup': {
    entry: 'workflow / click',
    reason: 'This control would open another tab or window.',
    next: 'Ask for approval to open the link in a background task tab, or handle its popup in an isolated test.',
  },
  'workflow.prompt': {
    entry: 'workflow',
    reason: 'A browser prompt requires user interaction.',
    next: 'Ask the user to handle the prompt. Verify the previous action before continuing.',
  },
  'tab.action_policy': {
    entry: 'tabs/open policy.actions',
    reason: 'The tab action policy blocks the requested action.',
    next: 'Ask before changing the requested policy or opening a new task tab with a revised list.',
  },
  'scenario.scope': {
    entry: 'cross_browser scenario',
    reason: 'The URL or action is outside the declared test scope.',
    next: 'Ask before widening the test scenario.',
  },
  'scenario.service_workers': {
    entry: 'cross_browser scenario',
    reason: 'Declarative network tests disable service workers for predictable request routing.',
    next: 'Ask the user in chat. After an explicit yes, retry the same scenario once with serviceWorkersApproved: true.',
  },
  'network.redaction': {
    entry: 'network/request and network/export',
    reason: 'The standard diagnostics redact authentication headers and HAR retains metadata only.',
    next: 'For a needed unredacted inspection, request approval and use test data in an isolated session.',
  },
};

export function describeRestriction(id, details = {}) {
  return { id, ...restrictions[id], ...details };
}

export class BrowserRestriction extends Error {
  constructor(id, details) {
    const restriction = describeRestriction(id, details);
    super(restriction.reason);
    this.restriction = restriction;
  }
}
