import { CronJob } from "schedule-jobs-with-cron";
import { Search } from "../search";
import { refreshPopularity } from "../popularity";

new CronJob("refreshSearch", Search.refreshDatabase, "0 0 * * *")
// Hourly: "popular" reflects new activity within the hour, and days falling out of the 30-day window
new CronJob("refreshPopularity", refreshPopularity, "30 * * * *")