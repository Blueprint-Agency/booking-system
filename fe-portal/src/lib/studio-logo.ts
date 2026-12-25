import type { Api } from "./api";

/** The studio's logo, or null for none: `/portal/admin/settings/logo`, admins only. */
export interface StudioLogo {
  logo_url: string | null;
}

const PATH = "/portal/admin/settings/logo";

/** What the backend takes: the two formats a Receipt PDF can draw. */
export const LOGO_ACCEPT = "image/png,image/jpeg";

export const getStudioLogo = (api: Api) => api.get<StudioLogo>(PATH);

export function uploadStudioLogo(api: Api, file: File): Promise<StudioLogo> {
  const form = new FormData();
  form.append("file", file);
  return api.post<StudioLogo>(PATH, form);
}

export const removeStudioLogo = (api: Api) => api.del<StudioLogo>(PATH);
