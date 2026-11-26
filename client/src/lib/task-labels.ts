export const TASK_TYPE_LABELS: Record<string, string> = {
  refresh_follower_count: "Follower Count Refresh",
  mass_refresh_follower_count: "Mass Follower Count Refresh",
  get_img: "Image Download",
  migrate_profile_image_tiers: "Migrate Profile Image Tiers",
  bake_image_variants: "Bake Image Variants",
  prm_s3_backup: "PRM-S3 Backup",
  import_social: "Social Extraction Import",
  import_instagram: "Instagram Import",
  import_instagram_backup: "Instagram Backup Import",
  import_sms: "SMS Backup Import",
  export_xml: "XML Export",
  import_xml: "XML Import",
  download_img_instagram: "Download Instagram Image",
  analyze_img_full: "Analyze Image (Full)",
  analyze_img_face: "Analyze Image (Face)",
  analyze_img_ocr: "Analyze Image (OCR)",
  transcribe_video: "Transcribe Video",
  analyze_img_metadata: "Analyze Image (Metadata)",
  analyze_img_llm: "Analyze Image (LLM)",
  convert_img: "Convert Image",
};

/**
 * Returns the human-readable label for a task type, falling back to the raw type string.
 */
export function getTaskLabel(type: string): string {
  return Object.hasOwn(TASK_TYPE_LABELS, type) ? TASK_TYPE_LABELS[type] : type;
}
