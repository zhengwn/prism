export type Property = { name: string } & (
  | { state: 'value'; value: string }
  | { state: 'unset' | 'unverified' | 'not_applicable' }
);

export type TemplateRef = { id: string; version: number };
export type PageMetadata = { tags?: string[]; properties?: Property[]; template?: TemplateRef };

// Preserve an explicit empty collection when submitting a removal.
export function metadataFields(value?: PageMetadata): PageMetadata {
  return {
    ...(value?.tags && { tags: value.tags }),
    ...(value?.properties && { properties: value.properties }),
    ...(value?.template && { template: value.template }),
  };
}
export type TemplateContent = { name: string; description: string; markdown: string; fields: string[] };
export type Template = TemplateRef & TemplateContent & { updatedAt: number; agentIds: string[] };
export type TemplateSummary = Omit<Template, 'markdown' | 'fields' | 'agentIds'>;
export type TemplateList = { items: TemplateSummary[]; next: string | null };
export type TemplateWrite = TemplateContent & { agentIds: string[]; requestId: string; baseVersion: number };
export const metadataLimits = {
  tags: 32, tag: 64, fields: 32, name: 80, value: 1024, description: 300, templateBytes: 64 * 1024,
} as const;
