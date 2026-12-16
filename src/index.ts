import { initializeDiscordBot } from "./discord/bot";
import { Router } from "./routes/router";
import { Search } from "./search";
import { refreshPopularity } from "./popularity";

Search.refreshDatabase()
refreshPopularity()
Router.initialize()
initializeDiscordBot()

import "./scheduled/refresh_search"