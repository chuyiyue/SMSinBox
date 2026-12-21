export interface AvatarMessage {
  from_number?: string | null;
  device_id?: string | null;
}

export interface AvatarDevice {
  id?: string | null;
  platform?: string | null;
}

export function flagCountryForNumber(from: unknown): string | null;

export function senderLogoSlug(from: unknown): string | null;

export function isNumericSenderId(from: unknown): boolean;

export function senderInitials(from: unknown): string;

export function senderTone(from: unknown): number;

export function avatarNode(
  message: AvatarMessage | null | undefined,
  devices: readonly AvatarDevice[],
): unknown;
