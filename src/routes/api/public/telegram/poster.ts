import { createFileRoute } from "@tanstack/react-router";
import { handlePosterUpload } from "@/lib/posters.server";

export const Route = createFileRoute("/api/public/telegram/poster")({
  server: {
    handlers: {
      POST: async ({ request }) => handlePosterUpload(request),
    },
  },
});
