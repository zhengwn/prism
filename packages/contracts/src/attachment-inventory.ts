export type StorageAmount = { files: number; bytes: number };
export type BindingState = 'active' | 'trash' | 'history';
export type AttachmentInventory = {
  active: StorageAmount;
  trash: StorageAmount;
  history: StorageAmount;
  unbound: StorageAmount;
  staging: StorageAmount;
  missing: StorageAmount;
};
export type AttachmentUse = {
  seq: number;
  kind: 'document' | 'source';
  targetId: string;
  title: string;
  version: number;
  state: BindingState;
  attachmentId: string;
  name: string;
};
export type AttachmentUses = {
  generation: number;
  items: AttachmentUse[];
  next: number | null;
};
