export function linkDestinationHost(href: string): string;

export type SmsTextSegment = { type: "text"; text: string };
export type SmsLinkSegment = { type: "link"; href: string; host: string };
export type SmsSegment = SmsTextSegment | SmsLinkSegment;

export function linkifySegments(text: string): SmsSegment[];
