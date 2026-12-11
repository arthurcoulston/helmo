/** Meeting scopes use exact record keys, not a guess about natural language. */
export interface MeetingScope {
  projects?: string[];
  tickets?: string[];
  topic?: string;
}

export interface MeetingMark extends MeetingScope {
  id: string;
  seat: string;
  session: string | null;
  expires_at: string;
}

export interface MeetingSubject {
  id?: string;
  project?: string | null;
  labels?: string[];
}

export function meetingMatches(scope: MeetingScope, subject: MeetingSubject): boolean {
  return Boolean(
    (subject.id && scope.tickets?.includes(subject.id)) ||
    (subject.project && scope.projects?.includes(subject.project)) ||
    (scope.topic && subject.labels?.includes('topic:' + scope.topic)),
  );
}

export function isLoopSession(session: string | undefined): boolean {
  return /^rev:/.test(session?.trim() ?? '');
}
