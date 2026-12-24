// The Analytics page: newsroom figures from Samvadia. Counts and reporter names only.
export interface AnalyticsDay {
  date: string; // YYYY-MM-DD, IST
  stories: number;
  whatsapp: number;
  outlook: number;
  portal: number;
  reporters: number; // how many different reporters sent something
  unmatched: number; // stories whose sender is not linked to a reporter
  districtKnown: number;
  approved: number; // stories approved on this day, whenever they came in
}

export interface AnalyticsDistrict {
  name: string | null; // null: the district is not known yet
  stories: number;
  today: number;
  reporters: number;
  approved: number;
}

export interface AnalyticsReporter {
  name: string;
  code: string;
  stories: number;
  today: number;
  daysActive: number;
  whatsapp: number;
  outlook: number;
  portal: number;
  withFiles: number;
  mostlyFrom: string | null;
}

export interface AnalyticsSpeed {
  id: string;
  label: string;
  middleMs: number | null; // the middle of the last checks, null when none answered
  slowestMs: number | null;
  checks: number; // how many checks answered
  failed: number; // how many got no good answer
}

export interface Analytics {
  generatedAt: string;
  from: string;
  to: string;
  today: string;
  firstDay: string; // no complete figures before this day
  days: AnalyticsDay[]; // newest first, days without stories included
  districts: AnalyticsDistrict[];
  emptyDistricts: string[];
  reporters: AnalyticsReporter[];
  silentReporters: string[];
  unmatched: { source: string; stories: number; senders: number }[];
  hours: { hour: number; stories: number }[]; // always 24, full days only
  fullDays: number;
  load: { lateJobs: number; databaseBytes: number | null };
  speed: AnalyticsSpeed[];
}
