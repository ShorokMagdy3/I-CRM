import type { CorsOptions } from "cors";
import env from "../env.js";

const getAllowedOrigins = (): boolean | string[] => {
  if (env.ALLOWED_ORIGINS) {
    if (env.ALLOWED_ORIGINS.trim() === "*") {
      return true;
    }
    return env.ALLOWED_ORIGINS.split(",")
      .map((origin) => origin.trim().replace(/\/+$/, ""))
      .filter(Boolean);
  }

  const fallbackOrigins = [env.FRONTEND_URL, env.FLUTTER_URL]
    .filter(Boolean)
    .map((origin) => origin.trim().replace(/\/+$/, ""));

  return env.NODE_ENV === "production" ? fallbackOrigins : true;
};

const corsOptions: CorsOptions = {
  origin: getAllowedOrigins(),
  methods: ["GET", "POST", "PATCH", "DELETE", "PUT"],
  credentials: true,
};

export default corsOptions;
