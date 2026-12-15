const mongoose = require('mongoose');
const Servers = require('../../mvc/models/serverModel');
const Users = require('../../mvc/models/userModel');
const Results = require('../../mvc/models/resultModel');
const Errors = require('../../mvc/models/errorModel');
const GameData = require('../../mvc/models/gameDataModel');

const { v4: uuidV4 } = require('uuid');
const {
	Client,
	ShardClientUtil,
	Options,
	IntentsBitField,
	MessageFlags,
	Message,
} = require('discord.js');
const axios = require('axios');
const moment = require('moment-timezone');
const { parseResult } = require('../parseResult');
const sgMail = require('@sendgrid/mail');
sgMail.setApiKey(process.env.SG_API_KEY);
const timezone = process.env.DEFAULT_TIMEZONE;
const hostname =
	process.env.NODE_ENV === 'development'
		? 'localhost:3000'
		: 'www.wordlebot.gg';
const settingsTokenDuration = 5;
/**
 * servers:
 * bot test 1: 1326735227980353620
 * bot test 2: 1328900288324698254
 */

const games = require('../gameList');
const achievements = require('../achievements');
const gameList = games.map((g) => g.name);
const authObj = {
	withCredentials: true,
	credentials: 'include',
	headers: {
		Authorization: `Bot ${process.env.WORDLE_BOT_TOKEN}`,
	},
};
const keyCaps = [
	'0️⃣',
	'1️⃣',
	'2️⃣',
	'3️⃣',
	'4️⃣',
	'5️⃣',
	'6️⃣',
	'7️⃣',
	'8️⃣',
	'9️⃣',
	'🔟',
];

const url = process.env.DISCORD_API_URL;

const client = new Client({
	makeCache: Options.cacheWithLimits({
		...Options.DefaultMakeCacheSettings,
		MessageManager: 50,
	}),
	sweepers: {
		...Options.DefaultSweeperSettings,
		messages: {
			interval: 3600, // Every hour.
			lifetime: 1800, // Remove messages older than 30 minutes.
		},
		users: {
			interval: 3600, // Every hour.
			filter: () => (user) => user.bot && user.id !== user.client.user.id, // Remove all bots.
		},
	},
	intents: [
		IntentsBitField.Flags.Guilds,
		// IntentsBitField.Flags.GuildMembers,
		IntentsBitField.Flags.GuildMessages,
		IntentsBitField.Flags.MessageContent,
	],
});

let me;

const sendAdminEmail = async (subject, text) => {
	const msg = {
		from: process.env.serveremail,
		to: process.env.email,
		reply_to: process.env.email,
		subject,
		text,
	};
	try {
		await sgMail.send(msg);
	} catch (e) {
		console.log(e);
	}
};
const logError = async (err) => {};

const updateData = async (doc, data) => {
	const dataProps = Object.getOwnPropertyNames(data);
	const props = Object.getOwnPropertyNames(doc._doc).filter((p) => {
		return (
			p !== '_id' &&
			p !== 'id' &&
			p !== '__v' &&
			dataProps.some((dp) => {
				return dp === p;
			})
		);
	});

	props.forEach((p) => {
		if (data[p] !== doc._doc[p]) {
			doc.markModified(p);
			doc._doc[p] = data[p];
		}
	});
	const toReturn = await doc.save();

	return toReturn;
};

const postQueue = [];
const coolDownTime = 400;
const maxFailures = 10;
let lastPostTime = null;
let nextPost = null;

const handlePostQueue = async () => {
	//see if it's been long enough since the last post request - if not, try again later to avoid rate limiting
	if (lastPostTime && Date.now() - lastPostTime < coolDownTime) {
		const timeLeft = coolDownTime - (Date.now() - lastPostTime);
		if (nextPost) clearTimeout(nextPost);
		nextPost = setTimeout(handlePostQueue, timeLeft);
		return;
	}

	const { type, action } = postQueue[0];
	if (type === 'reaction') {
		const { msg, emoji } = postQueue[0].data;
		if (emoji && msg) {
			const re = /^(\%[0-9A-F]{2})+$/;
			let encoded;
			if (emoji.match(re)) encoded = emoji;
			else encoded = encodeURIComponent(emoji);
			const channelId = msg.channelId ? msg.channelId : msg.channel_id;
			if (channelId) {
				try {
					if (action === 'add')
						await axios.put(
							`${url}/channels/${channelId}/messages/${msg.id}/reactions/${encoded}/@me`,
							null,
							authObj,
						);
					else if (action === 'remove')
						await axios.delete(
							`${url}/channels/${msg.channelId || msg.channel_id}/messages/${
								msg.id
							}/reactions/${encoded}/@me`,
							authObj,
						);

					postQueue.shift();
				} catch (err) {
					postQueue[0].failures++;
					console.log(err.response?.data);
					try {
						await Errors.create({
							description: 'Reaction failed',
							message: err.message || '',
							data: err.response?.data || null,
							stack: err.stack || null,
						});
					} catch (err2) {
						console.log(`Reaction failed - ${err.message}`);
					}
					// if (postQueue[0].failures === maxFailures)
					// 	await sendAdminEmail(
					// 		'Failed to react to Discord message',
					// 		err.response.data
					// 	);
				}
			} else {
				try {
					await Errors.create({
						description: 'Reaction failed',
						message: 'Channel ID not found in message',
						data: msg,
						stack: null,
					});
				} catch (err) {
					console.log(err.message);
				}
				postQueue.shift();
			}
		} else postQueue.shift();
	} else if (type === 'message') {
		const { data } = postQueue[0].data;
		const channelId = postQueue[0].data.channelId
			? postQueue[0].data.channelId
			: postQueue[0].channel_id
				? postQueue[0].channel_id
				: postQueue[0].channelId;
		if (channelId) {
			try {
				await axios.post(
					`${url}/channels/${channelId}/messages`,
					data,
					authObj,
				);
				postQueue.shift();
			} catch (err) {
				if (err?.response?.data) console.log(err.response.data);
				postQueue[0].failures++;
				if (postQueue[0].failures > maxFailures) {
					console.log(
						`Failed to send discord message (channel ID: ${channelId})`,
					);
				}
			}
		} else postQueue.shift();
	}
	lastPostTime = Date.now();
	if (postQueue.length > 0) {
		if (postQueue[0].failures > maxFailures) {
			const item = postQueue.shift();
			console.log(`Failed to address post queue item:`);
			console.log(item);
		}
		if (postQueue.length > 0)
			nextPost = setTimeout(handlePostQueue, coolDownTime);
	} else if (nextPost) clearTimeout(nextPost);
};

const addReaction = (msg, emoji) => {
	if (Array.isArray(emoji)) {
		return emoji.forEach((e, i) => {
			addReaction(msg, e);
		});
	}
	postQueue.push({
		type: 'reaction',
		action: 'add',
		data: {
			msg: { channelId: msg.channelId || msg.channel_id, id: msg.id },
			emoji,
		},
		failures: 0,
	});
	if (postQueue.length === 1) handlePostQueue();
};

const removeReaction = (msg, emoji) => {
	if (Array.isArray(emoji)) {
		return emoji.forEach((e, i) => {
			removeReaction(msg, e);
		});
	}
	postQueue.push({
		type: 'reaction',
		action: 'remove',
		data: { msg: { channelId: msg.channelId, id: msg.id }, emoji },
		failures: 0,
	});
	if (postQueue.length === 1) handlePostQueue();
};

const addMessage = (data) => {
	postQueue.push({ type: 'message', action: 'send', data, failures: 0 });
	if (postQueue.length === 1) handlePostQueue();
};

const getCharCodes = (str) => {
	for (var i = 0; i < str.length; i++) {
		// console.log(str.charAt(i), str.charCodeAt(i).toString(16));
	}
};

const checkCorrectServer = (guildId) => {
	const devGuilds = process.env.WORDLE_DEV_GUILD.split(',');
	if (process.env.NODE_ENV === 'development') {
		if (!devGuilds.includes(guildId)) return false;
	} else if (devGuilds.includes(guildId)) return false;
	return true;
};

const testRegex = (str) => {
	//		/Wordle (\d{1,3},)?(\d{3})+ [\dX]\/6(\*)?(\n)*(\n(\u2B1B|(\uD83D\uDFE9)|(\uD83D\uDFE8)){5}(.*)){1,6}/g;
	//	/Immaculate Grid (\d)+ (\d)\/9:(\n\D83D\DDC4\FE0F.*)?Rarity: (\d)+(\nIMMACULATE!)?(\n((\uD83D\uDFE9)|(\u2B1C\uFE0F)){3}){3}/g
	const regex =
		/\uD83C\uDFC8 Immaculate Grid (\d)+ (\d)\/9:(\n\uD83D\uDDC4\uFE0F \(from the archives\))?\nRarity: (\d)+(\nIMMACULATE!)?(\n((\uD83D\uDFE9)|(\u2B1C\uFE0F)){3}.*){3}/g;
	// /Immaculate Grid (\d)+ (\d)\/9:(\n.*)+Rarity: (\d)+\n(((\uD83D\uDFE9)|(\u2B1C\uFE0F)){3}.*\n){3}/g;
	const match = str.match(regex);
	const res = getCharCodes(str);
	return res;
};

const handleAchievements = async (data) => {
	const user = await Users.findById(data.user);
	if (!user) return;
	if (
		!user.achievements ||
		(typeof user.achievements).toLowerCase() !== 'object'
	) {
		user.achievements = {
			progress: [],
			completed: [],
		};
	} else if (!user.achievements.completed || !user.achievements.progress) {
		user.achievements = {
			progress: user.achievements.progress || [],
			completed: user.achievements.completed || [],
		};
	}
	//see what achievements can be accomplished with this one,
	//push to the user's list if not already there
	const gameAchievements = achievements.filter(
		(a) => a.games.length === 0 || a.games.includes(data.game),
	);
	const toReturn = [];
	//push to the user if they don't have data for this achievement
	await Promise.all(
		gameAchievements.map(async (a) => {
			//if they've already completed the achievement, don't try to push anything
			if (user.achievements.completed.some((ac) => ac.id === a.id)) return null;
			//otherwise get the data item (if any) in the user's progress that has the progress in it
			if (a.dataItem) {
				let existingProgress = user.achievements.progress.find(
					(ua) => ua.name === a.dataItem,
				);
				//push a fresh item to the user's progress if they haven't started on this one
				if (!existingProgress) {
					user.achievements.progress.push({
						name: a.dataItem,
						progress: null,
					});
					user.markModified('achievements');
				}
			}
		}),
	);
	await user.save();

	//for each applicable achievement
	const dataItemsUpdated = [];
	for (var i = 0; i < gameAchievements.length; i++) {
		const ga = gameAchievements[i];
		//if they've already completed this one, do nothing
		const completedItem = user.achievements.completed.find(
			(ca) => ca.id === ga.id,
		);
		if (completedItem) continue;
		//otherwise get the data item if there is one
		let di;
		if (ga.dataItem) {
			di = user.achievements.progress.find((ap) => ap.name === ga.dataItem);
			//update the progress once time
			if (!dataItemsUpdated.includes(ga.dataItem)) {
				di.progress = await ga.updateProgress(di?.progress, data);
				dataItemsUpdated.push(ga.dataItem);
			}
		} else {
			di = {
				progress: null,
			};
			di.progress = await ga.updateProgress(null, data);
		}

		//check for completion
		const complete = di?.progress ? await ga.isComplete(di.progress) : false;
		//if complete, write to the data and add it to the toReturn array of completed achievements
		if (complete) {
			const { name, id, description } = ga;
			user.achievements.completed.push({
				id,
				name,
				date: new Date(),
			});
			toReturn.push({
				name,
				id,
				description,
			});
		}
	}

	user.markModified('achievements');
	await user.save();

	return toReturn;
};

const processResults = async (usr, gameInfo) => {
	let failures = [];
	let successes = [];
	let achievements = [];

	const results = await Promise.all(
		gameInfo.map(async (info) => {
			return await Promise.all(
				info.match.map(async (match, i) => {
					const data = {
						user: usr._id,
						game: info.name,
						date: info.getDate(match),
					};

					if (!data.date) {
						failures.push({
							message: `No game date or number could be found in result for ${data.game}`,
							reaction: '📆',
						});
						return null;
					} else if (info.checkValidDate && !info.checkValidDate(data.date)) {
						failures.push({
							message: `${info.name} for ${moment
								.tz(data.date, timezone)
								.format('YYYY-MM-DD')} is not available for results yet.`,
							reaction: `🕒`,
						});
						return null;
					}
					let gameResult;
					try {
						gameResult = info.getData(match);
					} catch (err) {
						failures.push({
							message: `Unexpected error attempting to record result for ${data.game} on ${data.date}`,
							reaction: '❓',
						});
					}
					if (gameResult.status !== 0) {
						failures.push({ message: gameResult.message, reaction: '⚠️' });
						return null;
					}
					let existingResult = await Results.findOne(data);

					if (!existingResult)
						if (
							info.match.some((match2, j) => {
								let dateDiff;
								if (i > j)
									dateDiff =
										new Date(info.getDate(match2)) - new Date(data.date);
								else return false;
								return dateDiff === 0;
							})
						) {
							failures.push({
								message: `${data.game} ${
									gameResult.data.number
										? gameResult.data.number
										: data.date.getMonth() +
											1 +
											'/' +
											data.date.getDate() +
											'/' +
											data.date.getFullYear()
								} result was recorded, but was duplicated in your paste. Ensure you didn't mean to submit a different day's result.`,
								reaction: '👯',
							});
							return null;
						} else {
							successes.push({
								name: data.game,
								match,
							});
							const toCreate = {
								...data,
								createdDate: new Date(),
								data: gameResult.data,
							};
							const toReturn = await Results.create(toCreate);

							const reaction = info.getReaction(gameResult.data);
							return {
								data: toReturn,
								reaction,
							};
						}
					else {
						failures.push({
							message: `${data.game} ${
								gameResult.data.number
									? gameResult.data.number
									: data.date.getMonth() +
										1 +
										'/' +
										data.date.getDate() +
										'/' +
										data.date.getFullYear()
							} result was already found in the database. No duplicate entry added.`,
							reaction: '⚠️',
						});
						return null;
					}
				}),
			);
		}),
	);

	const allResults = results.reduce((p, c) => {
		if (!c) return [...p];
		else return [...p, ...c.filter((el) => el !== null).map((el) => el.data)];
	}, []);
	allResults.sort((a, b) => a.date - b.date);
	for (var i = 0; i < allResults.length; i++) {
		const toPush = await handleAchievements(allResults[i]);
		toPush.forEach((a) => {
			achievements.push(a);
		});
	}

	// if (process.env.NODE_ENV === 'development') await Results.deleteMany({});
	return {
		results,
		failures,
		successes,
		achievements,
	};
};

const checkCorrectChannel = async (srvr, msg, ...suppressWarnings) => {
	if (suppressWarnings.length === 0) suppressWarnings = false;
	else suppressWarnings = suppressWarnings[0];
	if (srvr.channelId && srvr.channelId !== msg.channelId) {
		try {
			const correctChannel = await axios.get(
				`${url}/channels/${srvr.channelId}`,
				authObj,
			);
			if (correctChannel) {
				if (!suppressWarnings)
					addMessage({
						channelId: msg.channelId,
						data: {
							content: `<@${msg.author.id}> This channel is not being monitored for game results. Please post them in <#${correctChannel.data.id}>, or have an administrator run "/sethome" here.`,
							message_reference: {
								type: 0,
								message_id: msg.id,
							},
						},
						flags: MessageFlags.Ephemeral,
					});
				return false;
			} else {
				srvr.channelId = msg.channelId;
				srvr.markModified('channelId');
				await srvr.save();
			}
		} catch (err) {
			return false;
		}
	} else if (!srvr.channelId) {
		srvr.channelId = msg.channelId;
		srvr.markModified('channelId');
		await srvr.save();
	}
	return true;
};

const updateServerData = async (guildId) => {
	//this should not happen - if the server's guild ID was not found for some reason, just return an error
	const serverData = (await axios.get(`${url}/guilds/${guildId}`, authObj))
		?.data;
	if (!serverData)
		return { status: 1, message: 'An unexpected error occurred' };

	//see if the server exists in our data. If not, create it
	let srvr = await Servers.findOne({ guildId });
	if (!srvr) {
		const newServer = {
			guildId,
			channelId: '',
			name: serverData.name || null,
			icon: serverData.icon || null,
			banner: serverData.banner || null,
			users: [],
			games: gameList,
			created: Date.now(),
		};
		srvr = await Servers.create(newServer);
		return srvr;
	}
	//if it exists, check it against the server's data and update the server's profile on the server if necessary
	else {
		const toReturn = await updateData(srvr, serverData);
		return toReturn;
	}
};

const updateUserData = async (userId) => {
	//this should not happen - if the server's guild ID was not found for some reason, just return an error
	const userData = (await axios.get(`${url}/users/${userId}`, authObj))?.data;
	if (!userData) return { status: 1, message: 'An unexpected error occurred' };

	//see if the user exists in our data. If not, create them
	let usr = await Users.findOne({ userId });
	if (!usr) {
		const newUser = {
			userId,
			username: userData.username,
			globalName: userData.global_name || null,
			avatar: userData.avatar || null,
			banner: userData.banner || null,
			banner_color: userData.banner_color || null,
			servers: [],
			achievements: {
				progress: [],
				completed: [],
			},
		};
		usr = await Users.create(newUser);
		return usr;
	}
	//if it exists, check it against the user's data and update the user's profile on the server if necessary
	else {
		const toReturn = await updateData(usr, userData);
		return toReturn;
	}
};

const updateLists = async (usr, srvr) => {
	//add the user to the server's user list if necessary
	if (
		!srvr.users.some((u) => {
			return u.toString() === usr._id.toString();
		})
	) {
		srvr.users.push(usr._id);
		srvr.markModified('users');
		await srvr.save();
	}
	//add the server to the user's list, if necessary
	if (
		!usr.servers.some((s) => {
			return s.toString() === srvr._id.toString();
		})
	) {
		usr.servers.push(srvr._id);
		usr.markModified('servers');
		await usr.save();
	}
};

let monthlyUpdateTimeout = null;
const formatLeadingZeroes = (n, digits) => {
	if (!Number.isInteger(n)) return n;
	let str = `${Math.abs(n)}`;
	for (var i = str.length; i < digits - (n < 0 ? 1 : 0); i++) {
		str = `0${str}`;
	}
	if (n < 0) str = `-${str}`;
	return str;
};

const getTimeStr = (ms) => {
	let s = Math.floor(ms / 1000);
	let m = Math.floor(s / 60);
	s = s % 60;
	let h = Math.floor(m / 60);
	m = m % 60;
	let d = Math.floor(h / 24);
	h = h % 24;
	return `${d}d ${h}h ${m}m ${s}s`;
};

//true if this shard process is responsible for the guild (always true when running without sharding)
const isOnThisShard = (guildId) => {
	if (!client.shard) return true;
	try {
		return client.shard.ids.includes(
			ShardClientUtil.shardIdForGuildId(guildId, client.shard.count),
		);
	} catch (err) {
		return false;
	}
};

const sendMonthlyUpdate = async () => {
	const currentDate = new Date();

	const currentDT = moment.tz(currentDate, timezone).format();

	if (!monthlyUpdateTimeout) {
		const nextMonth = formatLeadingZeroes(
			((currentDate.getMonth() + 1) % 12) + 1,
			2,
		);
		const year = currentDate.getFullYear() + (nextMonth === '01' ? 1 : 0);

		const nextUpdateDT = moment
			.tz(`${year}-${nextMonth}-01 00:00`, timezone)
			.format();

		const timeUntilNextUpdate =
			new Date(nextUpdateDT) - new Date(currentDT) + 1000;
		console.log(
			`Next monthly wordle update going out in ${getTimeStr(
				timeUntilNextUpdate,
			)}`,
		);
		//can't set a timeout for a time greater than what a 32-bit signed integer can hold - don't save the timeout, but set it for 2 weeks from now (about 1/2 month) if the amount of time is too big
		if (timeUntilNextUpdate >= Math.pow(2, 31) - 1) {
			setTimeout(sendMonthlyUpdate, 14 * 8640000);
			return;
		}
		//if the timeout is small enough, set it and save it, so when this runs again, it will actually send a message
		monthlyUpdateTimeout = setTimeout(sendMonthlyUpdate, timeUntilNextUpdate);
		return;
	}
	//clear the monthly update timeout
	monthlyUpdateTimeout = null;
	//every shard runs this timer, so each shard only messages the guilds that belong to it -
	//otherwise each server would get one copy of the update per shard
	const serverData = (
		await Servers.find().select('guildId channelId').lean()
	).filter((s) => isOnThisShard(s.guildId));
	console.log(
		`Sending monthly update to ${serverData.length} servers on shard ${
			client.shard ? client.shard.ids.join(',') : 'n/a'
		}`,
	);
	const sp = currentDT.split('-');
	let currentMonth = parseInt(sp[1]) - 1;
	let currentYear = parseInt(sp[0]);
	if (currentMonth === 0) {
		currentYear--;
		currentMonth = 12;
	}
	serverData.forEach((s) => {
		if (!checkCorrectServer(s.guildId))
			return console.log(
				`Not sending update to ${s.guildId} (env=${process.env.NODE_ENV})`,
			);
		addMessage({
			channelId: s.channelId,
			data: {
				content: `Your monthly server update is here: https://${hostname}/server/${s.guildId}/${currentYear}/${currentMonth}\nIf you enjoy this bot, please consider donating here: ${process.env.DONATE_LINK}`,
			},
		});
	});
	//reset the timeout for a monthly update until next month
	sendMonthlyUpdate();
};

client.on('interactionCreate', async (data) => {
	try {
		if (!checkCorrectServer(data.guildId)) return;
		if (!data.isChatInputCommand() && !data.isStringSelectMenu()) return;

		let { commandName } = data;
		if (!commandName) commandName = '';

		let content;
		if (data.isChatInputCommand() && !commandName)
			content = `Invalid or missing command`;
		else if (commandName.toLowerCase() === 'i')
			content = `Here is your personal stats page: https://${hostname}/player/${data.user.id}`;
		else if (commandName.toLowerCase() === 'we')
			content = `Here is your server stats page: https://${hostname}/server/${data.guildId}`;
		else if (commandName.toLowerCase() === 'faq')
			content = `Here is the FAQ page: https://${hostname}/faq/`;
		else if (commandName.toLowerCase() === 'docs')
			content = `Here is the documentation page: https://${hostname}/docs`;
		else if (commandName.toLowerCase() === 'addme') {
			let srvr = await Servers.findOne({ guildId: data.guildId });
			let usr = await Users.findOne({ userId: data.user.id });

			let serverAdded = false;
			let userAdded = false;

			if (!srvr) srvr = await updateServerData(data.guildId);
			if (!usr) usr = await updateUserData(data.user.id);
			if (!usr.servers.some((s) => s.toString() === srvr._id.toString())) {
				usr.servers.push(srvr._id);
				serverAdded = true;
				usr.markModified('servers');
				await usr.save();
			}
			if (!srvr.users.some((u) => u.toString() === usr._id.toString())) {
				srvr.users.push(usr._id);
				userAdded = true;
				srvr.markModified('users');
				await srvr.save();
			}
			if (serverAdded || userAdded) content = `Data saved.`;
			else content = `You are already associated with this server.`;
		} else if (commandName.toLowerCase() === 'myservers') {
			const usr = await Users.findOne({ userId: data.user.id }).populate(
				'servers',
			);
			//populated servers that no longer exist come back as null
			const serverData = (usr?.servers || [])
				.filter((s) => s)
				.map((s) => s.name);
			if (!usr) {
				content =
					'You are not registered as a player - please paste a result to register yourself.';
			} else if (serverData.length === 0) {
				content = 'You are not registered on any servers yet.';
			} else {
				content = `You are registered on the following servers:\n${serverData.join(
					'\n',
				)}`;
			}
		} else if (commandName.toLowerCase() === 'xpost') {
			let usr = await Users.findOne({ userId: data.user.id });
			if (!usr) usr = await updateUserData(data.user.id);
			if (!usr?._id) {
				content = 'Something went wrong - try again later';
			} else {
				//explicit true/false if given, otherwise switch the current setting
				const requested = data.options.getBoolean('enabled');
				const current = usr.crosspost !== false;
				const enabled = requested === null ? !current : requested;
				if (enabled !== current || usr.crosspost === undefined) {
					usr.crosspost = enabled;
					usr.markModified('crosspost');
					await usr.save();
				}
				content = enabled
					? `Crossposting is **on**. When you paste results, WordleBot will also post them in your other servers that track those games. Use \`/xpost enabled:False\` to turn it off.`
					: `Crossposting is **off**. Your results will only be recorded in the server where you paste them. Use \`/xpost enabled:True\` to turn it back on.`;
			}
		} else {
			//these commands all require admin to run them
			const srvr = await Servers.findOne({ guildId: data.guildId });
			if (!srvr) {
				return data.reply({
					type: 4,
					content: 'Server was not found in the data',
					flags: MessageFlags.Ephemeral,
				});
			}
			const serverData = (
				await axios.get(`${url}/guilds/${data.guildId}`, authObj)
			).data;

			const user = await axios.get(
				`${url}/guilds/${serverData.id}/members/${data.user.id}`,
				authObj,
			);
			if (!serverData || !user)
				return data.reply({
					type: 4,
					content: 'Something went wrong.',
					flags: MessageFlags.Ephemeral,
				});
			const roles = await Promise.all(
				user.data.roles.map(async (r) => {
					const role = await axios.get(
						`${url}/guilds/${serverData.id}/roles/${r}`,
						authObj,
					);
					return role.data;
				}),
			);

			const isOwner = data.user.id === serverData.owner_id;
			const isAdmin = roles.some((r) => {
				return (r.permissions & 8) === 8;
			});

			if (!isOwner && !isAdmin) {
				return data.reply({
					type: 4,
					content:
						'⛔ You must be an owner or admin to perform this command ⛔',
					flags: MessageFlags.Ephemeral,
				});
			}

			if (data.isChatInputCommand()) {
				if (data.commandName.toLowerCase() === 'setgames') {
					return data.reply({
						type: 4,
						content: `<@${data.user.id}> Select the games to track on this server.`,
						components: [
							{
								type: 1,
								components: [
									{
										type: 3,
										custom_id: 'game_select',
										options: gameList.map((g) => {
											return {
												label: g,
												value: g,
												default: srvr.games.includes(g),
											};
										}),
										placeholder: 'Choose games',
										min_values: 0,
										max_values: gameList.length,
									},
								],
							},
						],
						flags: MessageFlags.Ephemeral,
					});
				} else if (data.commandName.toLowerCase() === 'settings') {
					const id = uuidV4();
					srvr.settingsToken = id;
					srvr.settingsTokenExpires =
						Date.now() + settingsTokenDuration * 60 * 1000;
					srvr.settingsTokenUsed = false;
					srvr.markModified('settingsToken');
					srvr.markModified('settingsTokenExpires');
					srvr.markModified('settingsTokenUsed');
					await srvr.save();
					content = `Do not share this link - it is good for only ${settingsTokenDuration} minutes, or one click. After you save your settings, you will need to run this command again to generate a new link. Edit your server settings at the link here: https://${hostname}/settings/${id}`;
				} else if (data.commandName.toLowerCase() === 'sethome') {
					srvr.channelId = data.channelId;
					srvr.markModified('channelId');
					await srvr.save();
					content = 'Home channel set';
				} else if (data.commandName.toLowerCase() === 'delete') {
					const id = uuidV4();
					srvr.editToken = id;
					srvr.editTokenExpires =
						Date.now() + settingsTokenDuration * 60 * 1000;
					srvr.editTokenUsed = false;
					srvr.editingUser = user.data.global_name
						? user.data.global_name
						: user.data.username;
					srvr.markModified('editToken');
					srvr.markModified('editTokenExpires');
					srvr.markModified('editTokenUsed');
					srvr.markModified('editingUser');
					await srvr.save();
					content = `Do not share this link - it is good for only ${settingsTokenDuration} minutes, or one click. After you leave the page, you will need to run this command again to generate a new link. Delete results at the link here: ${
						process.env.NODE_ENV === 'production' ? 'https' : 'http'
					}://${hostname}/server/delete/${
						srvr.guildId
					}/${id}. You are responsible for telling your users that their results were deleted.`;
				}
			} else if (data.isStringSelectMenu()) {
				if (data.customId === 'game_select') {
					const userId = data.message.content
						.split(' ')[0]
						.split('@')[1]
						.split('>')[0];

					if (data.message.interactionMetadata.user.id === userId) {
						srvr.games = data.values;
						srvr.markModified('games');
						await srvr.save();

						content =
							`You have set your server game list to:\n${data.values.join(
								', ',
							)}` +
							(data.values.length === gameList.length
								? `\nOther game results may be posted and recorded, but will not show up on standings reports unless you enable them here.`
								: '');
					} else content = `This message was not intended for you.`;
				}
			}
		}
		return data.reply({
			type: 4,
			content,
			flags: MessageFlags.Ephemeral,
		});
	} catch (err) {
		console.log('Error creating interaction');
		console.log(err);
		return data.reply({
			type: 4,
			content: 'Something went wrong - try again later',
			flags: MessageFlags.Ephemeral,
		});
	}
});

const handleMessageCreate = async (msg) => {
	try {
		if (!checkCorrectServer(msg.guildId)) return;

		if (!msg.author) {
			console.log('No msg author');
			console.log(msg);
			await Errors.create({
				description: 'Parse failed',
				message: 'No message author',
				data: msg,
				stack: null,
			});
			return;
		} else if (!me) {
			await Errors.create({
				description: 'Parse failed',
				message: 'Me not defined',
				data: null,
				stack: null,
			});
			return console.log('Me not defined');
		}
		//if there's no author, or the author is the bot, or the bot is not defined, return
		if (!msg?.author || !me || msg.author.id === me.id) return;

		//see if it's a game result being posted, and if not, ignore the message.
		const gameInfo = parseResult(msg.content);

		if (process.env.NODE_ENV === 'development') testRegex(msg.content);
		if (!gameInfo || gameInfo.length === 0) return;

		// check the current discord server data against what we have in the DB,
		// if it exists, and update the data accordingly
		const srvr = await updateServerData(msg.guildId);

		//if so, see if there is a valid home channel set, set it if not, and ignore the result if not in the home channel
		const correctChannel = await checkCorrectChannel(srvr, msg);

		if (!correctChannel) return;

		// check the current discord user data against what we have in the DB,
		// if it exists, and update the data accordingly
		const usr = await updateUserData(msg.author.id);
		//update the list of users on the server, and the list of servers on the user, if necessary
		await updateLists(usr, srvr);

		//process the actual result string(s)
		const { results, failures, successes, achievements } = await processResults(
			usr,
			gameInfo,
		);

		//message or reaction with results of post
		if (failures.length !== 0) {
			addReaction(msg, '⚠️');
			addMessage({
				channelId: msg.channelId,
				data: {
					content: `<@${msg.author.id}> ${
						successes.length > 0
							? successes.length +
								(successes.length > 1 ? ' results were' : ' result was') +
								' successfully posted. '
							: ''
					}One or more failures occurred while posting results:\n${failures
						.map((f) => `⚠️ ${f.message}`)
						.join('\n')}`,
					message_reference: {
						type: 0,
						message_id: msg.id,
					},
					flags: MessageFlags.Ephemeral,
				},
			});
		} else {
			if (results.length > 1 || results[0].length > 1) {
				if (successes.length <= 10) {
					try {
						addReaction(msg, [keyCaps[successes.length], '✅']);
					} catch (err) {
						console.log(keyCaps[successes.length]);
					}
				} else {
					addReaction(msg, '✅');

					addMessage({
						channelId: msg.channelId,
						data: {
							content: `<@${msg.author.id}> ${successes.length} ${
								successes.length === 1 ? 'result' : 'results'
							} successfully parsed`,
							message_reference: {
								type: 0,
								message_id: msg.id,
							},
						},
						flags: MessageFlags.Ephemeral,
					});
				}
			} else addReaction(msg, results[0][0].reaction);
		}
		//handle achievements
		if (achievements.length > 0) {
			addReaction(msg, '🎖️');
			addMessage({
				channelId: msg.channelId,
				data: {
					content: `<@${msg.author.id}> Congratulations! You've unlocked ${
						achievements.length === 1
							? 'an achievement'
							: `${achievements.length} achievements`
					}!\n${achievements
						.map((a) => {
							return `\t🎖️ ${a.name}: ${a.description}`;
						})
						.join('\n')}`,
					message_reference: {
						type: 0,
						message_id: msg.id,
					},
				},
			});
		}

		//handle crossposting message if user is part of multiple servers (unless they turned it off with /xpost)
		const serversToRemove = [];

		if (usr.crosspost !== false && checkCorrectServer(srvr.guildId)) {
			usr.servers.forEach(async (s) => {
				if (s._id.toString() !== srvr._id.toString()) {
					try {
						const otherServer = await Servers.findById(s._id);
						if (!otherServer || !checkCorrectServer(otherServer.guildId))
							return;
						if (otherServer && otherServer.channelId) {
							//make sure the member is still a part of that server (in discord's record)
							try {
								await axios.get(
									`${url}/guilds/${otherServer.guildId}/members/${msg.author.id}`,
									authObj,
								);
								const toSend = successes.filter((su) => {
									return otherServer.games.includes(su.name);
								});

								if (toSend.length > 0)
									return addMessage({
										channelId: otherServer.channelId,
										data: {
											content: `On behalf of <@${msg.author.id}>:\n${toSend
												.map((su) => su.match)
												.join('\n\n')}`,
										},
									});
							} catch (err) {
								serversToRemove.push(s._id);
							}
						}
					} catch (err) {
						console.log(err.message);
						return;
					}
				}
				return null;
			});
			//for every server where the user is no longer a member
			if (serversToRemove.length > 0) {
				const user = await Users.findById(usr._id);
				await Promise.all(
					serversToRemove.map(async (s) => {
						//remove the user from the server's list
						const server = await Servers.findById(s);
						server.users = server.users.filter(
							(u) => u.toString() !== user._id.toString(),
						);
						await server.save();
						//remove the server from the user's list
						user.servers = user.servers.filter(
							(srv) => srv.toString() !== s.toString(),
						);
					}),
				);
				s.markModified('users');
				await s.save();
			}
		}
	} catch (err) {
		console.log(err);
		await Errors.create({
			description: 'Error parsing new message',
			message: err.message || '',
			data: err.response?.data || null,
			stack: err.stack || null,
		});
	}
};

const handleMessageUpdate = async (oldMessage, newMessage) => {
	try {
		if (!checkCorrectServer(newMessage.guildId)) return;
		else if (!me) return console.log('Me not defined');

		if (!newMessage?.author?.id || newMessage.author.id === me.id) return;

		// check the current discord server data against what we have in the DB,
		// if it exists, and update the data accordingly
		const srvr = await updateServerData(newMessage.guildId);

		//see if it's a game result being posted, and if not, ignore the message.
		const oldGameInfo = parseResult(oldMessage.content);
		const newGameInfo = parseResult(newMessage.content);

		if (!newGameInfo || newGameInfo.length === 0) {
			if (process.env.NODE_ENV === 'development') testRegex(newMessage.content);
			return;
		}

		//if not, see if there is a valid home channel set, and ignore the result if not in the home channel
		const correctChannel = await checkCorrectChannel(srvr, newMessage);
		if (!correctChannel) return;

		//3 categories of things can happen: adding, removing, or editing entries
		// we could just delete the original info from the DB and re-add whatever is in the edited message,
		// but that would take longer and we would not have the necessary information to acknowledge the request
		const oldGameList = [];
		oldGameInfo.forEach((info) => {
			info.match.forEach((match) => {
				oldGameList.push({
					...info,
					match: [match],
				});
			});
		});
		const newGameList = [];
		newGameInfo.forEach((info) => {
			info.match.forEach((match) => {
				newGameList.push({
					...info,
					match: [match],
				});
			});
		});

		const added = newGameList.filter((info) => {
			return oldGameList.every((oldInfo) => {
				if (oldInfo.name !== info.name) return true;
				return (
					info.getDate(info.match[0]) - oldInfo.getDate(oldInfo.match[0]) !== 0
				);
			});
		});

		if (added.length > 0) {
			// check the current discord user data against what we have in the DB,
			// if it exists, and update the data accordingly
			const usr = await updateUserData(newMessage.author.id);

			//update the list of users on the server, and the list of servers on the user, if necessary
			await updateLists(usr, srvr);

			const { failures, successes } = await processResults(usr, added);

			if (failures.length !== 0) {
				addReaction(newMessage, '⚠️');
				addMessage({
					channelId: newMessage.channelId,
					data: {
						content: `<@${newMessage.author.id}> On edit, ${
							successes.length > 0
								? successes.length +
									(successes.length > 1 ? ' results were' : ' result was') +
									' successfully added. '
								: ''
						}One or more failures occurred while posting edited results:\n${failures
							.map((f) => `⚠️ ${f}`)
							.join('\n')}`,
						message_reference: {
							type: 0,
							message_id: newMessage.id,
						},
						flags: MessageFlags.Ephemeral,
					},
				});
			} else {
				try {
					addReaction(newMessage, ['✏️']);
					addMessage({
						channelId: newMessage.channelId,
						data: {
							content: `<@${newMessage.author.id}> On edit, ${
								successes.length > 0
									? successes.length +
										(successes.length > 1 ? ' results were' : ' result was') +
										' successfully added. '
									: ''
							}`,
							message_reference: {
								type: 0,
								message_id: newMessage.id,
							},
							flags: MessageFlags.Ephemeral,
						},
					});
				} catch (err) {
					console.log(err.data);
				}
			}

			//crosspost newly-added results, unless the user turned it off with /xpost
			if (successes.length > 0 && usr.crosspost !== false) {
				const serversToRemove = [];
				await Promise.all(
					usr.servers.map(async (s) => {
						if (s._id.toString() !== srvr._id.toString()) {
							const otherServer = await Servers.findById(s._id);
							//make sure the member is still a part of that server (in discord's record)
							const members = await axios.get(
								`${url}/guilds/${otherServer.guildId}/members`,
								authObj,
							);
							if (
								members &&
								!members.some((m) => m.user.id === newMessage.author.id)
							) {
								serversToRemove.push(s._id);
								return;
							}
							if (otherServer && otherServer.channelId) {
								return addMessage({
									channelId: otherServer.channelId,
									data: {
										content: `On behalf of <@${newMessage.author.id}>:\n${successes
											.map((su) => su.match)
											.join('\n\n')}`,
									},
								});
							}
						}
						return null;
					}),
				);

				//for every server where the user is no longer a member
				if (serversToRemove.length > 0) {
					const user = await Users.findById(usr._id);
					await Promise.all(
						serversToRemove.map(async (s) => {
							//remove the user from the server's list
							const server = await Servers.findById(s);
							server.users = server.users.filter(
								(u) => u.toString() !== user._id.toString(),
							);
							await server.save();
							//remove the server from the user's list
							user.servers = user.servers.filter(
								(srv) => srv.toString() !== s.toString(),
							);
							s.markModified('users');
							await s.save();
						}),
					);
				}
			}
		}
	} catch (err) {
		await Errors.create({
			description: 'Error editing message',
			message: err.message || '',
			data: err.response?.data || null,
			stack: err.stack || null,
		});
	}
};

client.once('ready', async (c) => {
	try {
		const res = await axios.get(`${url}/users/@me`, authObj);
		me = res.data;
		const databaseStr =
			process.env.NODE_ENV === 'development'
				? process.env.DATABASE_DEV
				: process.env.DATABASE;
		const DB = databaseStr.replace('<PASSWORD>', process.env.DB_PASSWORD);
		mongoose.connect(DB).then(async () => {
			client.on('messageCreate', handleMessageCreate);
			client.on('messageUpdate', handleMessageUpdate);
			console.log('Wordle Bot ready!');
			try {
				await sendMonthlyUpdate();
			} catch (err) {
				console.log(err.stack);
			}
		});
	} catch (err) {
		console.log(`Error on client ready`);
	}
});

// const sandbox = require('../../sandbox');
client.login(process.env.WORDLE_BOT_TOKEN);
module.exports = client;
