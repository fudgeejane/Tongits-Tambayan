# Deploying on Vercel

This app uses Socket.IO over WebSockets. Vercel can host the WebSocket function, and Redis shares game rooms and socket events across function instances. See [Vercel's WebSocket Functions documentation](https://vercel.com/docs/functions/websockets) for platform details.

## Configure Redis

Create a Redis database that supports the standard Redis protocol and Pub/Sub. Add its `rediss://` connection URL as `REDIS_URL` in the Vercel project's Environment Variables for the environments you deploy.

Your local `.env` is not automatically uploaded to Vercel. The Upstash Vercel integration can add `REDIS_URL` to the project, or you can add it manually in Project Settings.

The REST-only Redis credentials (`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`) are not enough; the Socket.IO Redis adapter needs a Redis connection URL that supports Pub/Sub.

## Deploy

Import the repository into Vercel and deploy with the repository root as the project root. The configured build command runs `npm test`. No separate Vercel backend project is needed.

The game reconnects WebSockets when Vercel closes a function at its duration limit. Room state and pending turn/bot/disconnect deadlines are stored in Redis so another function instance can resume them.
