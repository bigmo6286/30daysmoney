export interface Bar {
  /** Open time, ms since epoch (UTC). */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface Funding {
  /** Settlement time, ms since epoch. */
  t: number;
  /** Rate for the period; positive means longs pay shorts. */
  rate: number;
}

export type Side = -1 | 0 | 1;
