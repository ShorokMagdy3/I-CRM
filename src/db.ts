import { prisma } from "./lib/prisma.js";
import { syncChatWindows } from "./api/whatsapp/whats.servises.js";

async function main() {
  try {
    const result = await prisma.$queryRaw`SELECT 1`;
    console.log("Database connected:", result);
    await syncChatWindows();
  } catch (error) {
    console.error("Database connection failed:", error);
  }
}

export default main;
