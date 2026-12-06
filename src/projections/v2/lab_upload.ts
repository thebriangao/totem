import { z } from "zod";

const UploadResponse = z.strictObject({
  navigation: z.object({
    screen: z.literal("ADVANCED_LABS_EDIT_BIOMARKERS"),
    parameters: z.object({ test_id: z.string().min(1).max(200).optional() }).optional(),
  }).nullish(),
});

export function projectLabUpload(body: unknown): { next_screen?: string; test_id?: string } | null {
  const result = UploadResponse.safeParse(body);
  if (!result.success) return null;
  const navigation = result.data.navigation;
  if (!navigation) return {};
  const id = navigation.parameters?.test_id;
  return id ? { next_screen: navigation.screen, test_id: id } : { next_screen: navigation.screen };
}
