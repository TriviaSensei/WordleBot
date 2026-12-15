const express = require('express');
const app = express();
const dotenv = require('dotenv');
const mongoose = require('mongoose');
const morgan = require('morgan');
const { ShardingManager } = require('discord.js');

Error.stackTraceLimit = 25;
process.on('unhandledRejection', (reason, promise) => {
	console.log('Unhandled rejection error');
	console.log(reason);
	console.trace();
});
dotenv.config({ path: './config.env' });
const port = process.env.PORT || 3000;

console.log(`NODE ENV: ${process.env.NODE_ENV}`);

const databaseStr =
	process.env.NODE_ENV === 'development'
		? process.env.DATABASE_DEV
		: process.env.DATABASE;
const DB = databaseStr.replace('<PASSWORD>', process.env.DB_PASSWORD);
mongoose.connect(DB).then(async () => {
	console.log('DB connection successful');
});
const server = app.listen(port, () => {
	console.log(`App running on port ${port}`);
});

const viewRouter = require('./mvc/routes/viewRoutes');
const wordleRouter = require('./mvc/routes/wordleRoutes');
// const wordleBot = require('./utils/wordleBot/wordleBot');
const manager = new ShardingManager('./utils/wordleBot/wordleBot.js', {
	token: process.env.WORDLE_BOT_TOKEN,
});
manager.on('shardCreate', (shard) => {
	console.log(`Launched shard ${shard.id}`);
});

//if the bot can't start (e.g. Discord/Cloudflare is temporarily blocking this IP), try again later
//instead of leaving the bot offline until the next manual restart
const spawnRetryDefaultMs = 30 * 60 * 1000;
const spawnRetryMaxMs = 24 * 60 * 60 * 1000;
let spawnRetryTimeout = null;
const spawnShards = async () => {
	spawnRetryTimeout = null;
	try {
		await manager.spawn();
	} catch (err) {
		//once any shard exists, the manager respawns failed shards itself - don't spawn a second set
		if (manager.shards.size > 0) {
			console.log('Error while spawning shards:');
			console.log(err);
			return;
		}
		//when Discord refuses the shard-count request, discord.js throws the raw fetch Response
		const isResponse =
			typeof err?.status === 'number' &&
			typeof err?.headers?.get === 'function';
		const retryAfterSec = isResponse
			? Number(err.headers.get('retry-after'))
			: NaN;
		const delay =
			retryAfterSec > 0
				? Math.min(retryAfterSec * 1000 + 60 * 1000, spawnRetryMaxMs)
				: spawnRetryDefaultMs;

		if (isResponse) {
			const blocked =
				err.status === 429 &&
				(err.headers.get('content-type') || '').includes('text/html');
			console.log(
				`Could not start the bot: Discord API returned ${err.status} ${err.statusText} for ${err.url}${
					blocked
						? ' - Cloudflare is temporarily blocking requests from this IP address'
						: ''
				}${retryAfterSec > 0 ? ` (retry-after: ${retryAfterSec}s)` : ''}`,
			);
		} else {
			console.log(`Could not start the bot: ${err?.message || err}`);
		}
		console.log(
			`Retrying bot startup at ${new Date(Date.now() + delay).toISOString()}`,
		);
		spawnRetryTimeout = setTimeout(spawnShards, delay);
	}
};
spawnShards();

const path = require('path');

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());
app.use(morgan('dev'));
app.set('view engine', 'pug');
//directory for views is /views
app.set('views', path.join(__dirname, 'mvc/views'));

app.use('/api/v1/wordle', wordleRouter);

app.use('/', viewRouter);

const dt = new Date();
console.log(`Server started at ${dt}`);
const logInterval = 30 * 60 * 1000;
const timeLeft = logInterval - (Date.parse(dt) % logInterval);

if (process.env.NODE_ENV === 'production') {
	setTimeout(() => {
		setInterval(() => {
			console.log(new Date());
		}, logInterval);
	}, timeLeft);
}

const handleShutdown = async () => {
	console.log('Shutting down.');
	console.trace();
	if (spawnRetryTimeout) clearTimeout(spawnRetryTimeout);
	server.close(() => {
		console.log('Process terminated.');
	});
};
process.on('SIGTERM', handleShutdown);
