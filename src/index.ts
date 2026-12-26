import env from "./env.js";
import main from "./db.js";
import { server } from "./socket.js";
import "./workers/message.worker.js";
import "./workers/status.worker.js";
import "./workers/brodcast.worker.js";
import "./workers/meta.worker.js";
import "./workers/tiktok.worker.js";
import { startRequestQueueScheduler } from "./api/requests/request.services.js";
import { startUnansweredChatReminderScheduler } from "./services/chat-response-reminder.service.js";
import { startOverdueTasksScheduler } from "./utils/taskHelper.js";
import { startCallsScheduler } from "./services/calls/calls.service.js";
import { startInboundCallPushWatcher } from "./services/calls/inboundCallPush.service.js";
import { startDealAutoLossScheduler, startDealTravelReminderScheduler } from "./api/deals/deal.services.js";
import { startDeviceTokenCleanupScheduler } from "./services/deviceTokenCleanup.service.js";

// A stray rejected promise (e.g. a fire-and-forget socket/FCM/DB call) must not take
// down the API, the sockets and the message workers that all live in this process.
process.on("unhandledRejection", (reason) => {
  console.error("[server] Unhandled promise rejection (process kept alive):", reason);
});

startRequestQueueScheduler();
startUnansweredChatReminderScheduler();
startOverdueTasksScheduler();
startCallsScheduler();
startInboundCallPushWatcher();
startDealTravelReminderScheduler();
startDealAutoLossScheduler();
startDeviceTokenCleanupScheduler();

server.listen(env.PORT, () => {
  env.NODE_ENV === "development"
    ? console.log(`app runs on http://localhost:${env.PORT}`)
    : console.log(`app runs on ${env.PORT}`);
  main();
});
