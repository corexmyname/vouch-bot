require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const {
    Client,
    GatewayIntentBits,
    Partials,
    SlashCommandBuilder,
    REST,
    Routes,
    PermissionFlagsBits,
    EmbedBuilder,
    MessageFlags
} = require('discord.js');

const config = require('./config.json');
const ignorePath = path.join(__dirname, 'data', 'ignore.json');
const vouchedPath = path.join(__dirname, 'data', 'vouched.json');
const avatarPath = path.join(__dirname, 'assets', 'bot.png');

const readIgnore = () => {
    try {
        return JSON.parse(fs.readFileSync(ignorePath, 'utf8'));
    } catch {
        return { users: [], bots: [] };
    }
};

const writeIgnore = (data) => {
    fs.mkdirSync(path.dirname(ignorePath), { recursive: true });
    fs.writeFileSync(ignorePath, JSON.stringify(data, null, 2));
};

const readVouched = () => {
    try {
        return JSON.parse(fs.readFileSync(vouchedPath, 'utf8'));
    } catch {
        return {};
    }
};

const writeVouched = (data) => {
    fs.mkdirSync(path.dirname(vouchedPath), { recursive: true });
    fs.writeFileSync(vouchedPath, JSON.stringify(data, null, 2));
};

const hasAlreadyVouched = (userId) => Boolean(readVouched()[userId]);

const markVouched = (userId, message) => {
    const data = readVouched();
    data[userId] = { at: Date.now(), message: String(message).slice(0, 500) };
    writeVouched(data);
};

const isIgnored = (author) => {
    const data = readIgnore();
    if (author.bot) return data.bots.includes(author.id) || data.users.includes(author.id);
    return data.users.includes(author.id);
};

const isServerAdmin = (member) => {
    if (!member) return false;
    return member.permissions.has(PermissionFlagsBits.Administrator)
        || member.permissions.has(PermissionFlagsBits.ManageGuild);
};

/** Stable User#XXXX per Discord user (4 digits). */
function vouchWebhookName(userId) {
    let hash = 0;
    for (let i = 0; i < userId.length; i++) {
        hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
    }
    const num = String(hash % 10000).padStart(4, '0');
    return `User#${num}`;
}

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers
    ],
    partials: [Partials.Channel, Partials.Message]
});

const commands = [
    new SlashCommandBuilder()
        .setName('vouchb')
        .setDescription('post a vouch as bot')
        .addStringOption(o =>
            o.setName('message')
                .setDescription('your vouch message')
                .setRequired(true)
                .setMaxLength(1900)
        )
        .toJSON(),
    new SlashCommandBuilder()
        .setName('vouch-ignore')
        .setDescription('manage users/bots ignored by auto-delete (admins only)')
        .addSubcommand(s =>
            s.setName('add')
                .setDescription('ignore a user or bot so their messages are not deleted')
                .addUserOption(o =>
                    o.setName('target')
                        .setDescription('user or bot to ignore')
                        .setRequired(true)
                )
        )
        .addSubcommand(s =>
            s.setName('remove')
                .setDescription('stop ignoring a user or bot')
                .addUserOption(o =>
                    o.setName('target')
                        .setDescription('user or bot to remove from ignore list')
                        .setRequired(true)
                )
        )
        .addSubcommand(s =>
            s.setName('list')
                .setDescription('show ignore list')
        )
        .toJSON()
];

async function deployCommands() {
    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
    await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), { body: commands });
    console.log('[vouch] commands deployed');
}

async function sendVouchLog(voucher, message, channel) {
    const logId = config.LOG_CHANNEL_ID;
    if (!logId) return;
    try {
        const logChannel = await client.channels.fetch(logId);
        if (!logChannel?.isTextBased()) return;
        const embed = new EmbedBuilder()
            .setColor(0x5865F2)
            .setTitle('New vouch')
            .addFields(
                { name: 'User', value: `${voucher.tag} (\`${voucher.id}\`)`, inline: false },
                { name: 'Channel', value: `${channel}`, inline: true },
                { name: 'Message', value: message.slice(0, 1024) || '*empty*', inline: false }
            )
            .setTimestamp();
        await logChannel.send({ embeds: [embed] });
    } catch (e) {
        console.error('[vouch] failed to send log:', e.message);
    }
}

client.once('ready', () => {
    console.log(`[vouch] logged in as ${client.user.tag}`);
});

client.on('messageCreate', async (message) => {
    if (!message.guild) return;
    if (!config.VOUCH_CHANNEL_ID) return;
    if (message.channel.id !== config.VOUCH_CHANNEL_ID) return;
    if (message.author.id === client.user.id) return;
    if (isIgnored(message.author)) return;
    // webhook posts from /vouchb use webhook identity — don't delete those
    if (message.webhookId) return;

    try {
        await message.delete();
    } catch {
        // missing Manage Messages / already deleted
    }
});

client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    if (interaction.commandName === 'vouchb') {
        const text = interaction.options.getString('message', true);
        const vouchChannelId = config.VOUCH_CHANNEL_ID;

        if (vouchChannelId && interaction.channelId !== vouchChannelId) {
            return interaction.reply({
                content: `only use this in <#${vouchChannelId}>`,
                flags: MessageFlags.Ephemeral
            });
        }

        if (!interaction.channel?.isTextBased()) {
            return interaction.reply({ content: 'cant use this here', flags: MessageFlags.Ephemeral });
        }

        if (hasAlreadyVouched(interaction.user.id)) {
            return interaction.reply({
                content: 'you already vouched. only 1 vouch per user.',
                flags: MessageFlags.Ephemeral
            });
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        // re-check after defer in case of double-click
        if (hasAlreadyVouched(interaction.user.id)) {
            return interaction.editReply({ content: 'you already vouched. only 1 vouch per user.' });
        }

        let webhook;
        try {
            const avatar = fs.existsSync(avatarPath) ? fs.readFileSync(avatarPath) : undefined;
            const displayName = vouchWebhookName(interaction.user.id);
            webhook = await interaction.channel.createWebhook({
                name: displayName,
                avatar,
                reason: `vouch by ${interaction.user.id}`
            });

            await webhook.send({
                content: text,
                username: displayName,
                avatarURL: undefined,
                allowedMentions: { parse: [] }
            });

            markVouched(interaction.user.id, text);
            await sendVouchLog(interaction.user, text, interaction.channel);
            await interaction.editReply({ content: 'vouch posted.' });
        } catch (e) {
            console.error('[vouch] failed:', e);
            await interaction.editReply({ content: `failed: ${e.message}` }).catch(() => {});
        } finally {
            if (webhook) await webhook.delete().catch(() => {});
        }
        return;
    }

    if (interaction.commandName === 'vouch-ignore') {
        if (!isServerAdmin(interaction.member)) {
            return interaction.reply({ content: 'admins only', flags: MessageFlags.Ephemeral });
        }

        const sub = interaction.options.getSubcommand();
        const data = readIgnore();

        if (sub === 'list') {
            const users = data.users.map(id => `<@${id}> (\`${id}\`)`).join('\n') || '*none*';
            const bots = data.bots.map(id => `<@${id}> (\`${id}\`)`).join('\n') || '*none*';
            return interaction.reply({
                content: `**Ignored users**\n${users}\n\n**Ignored bots**\n${bots}`,
                flags: MessageFlags.Ephemeral
            });
        }

        const target = interaction.options.getUser('target', true);
        const list = target.bot ? data.bots : data.users;

        if (sub === 'add') {
            if (!list.includes(target.id)) list.push(target.id);
            writeIgnore(data);
            return interaction.reply({
                content: `now ignoring ${target.bot ? 'bot' : 'user'} ${target.tag} (\`${target.id}\`)`,
                flags: MessageFlags.Ephemeral
            });
        }

        if (sub === 'remove') {
            const next = list.filter(id => id !== target.id);
            if (target.bot) data.bots = next;
            else data.users = next;
            writeIgnore(data);
            return interaction.reply({
                content: `removed ${target.tag} from ignore list`,
                flags: MessageFlags.Ephemeral
            });
        }
    }
});

(async () => {
    if (!process.env.DISCORD_TOKEN || !process.env.CLIENT_ID) {
        console.error('set DISCORD_TOKEN and CLIENT_ID in .env');
        process.exit(1);
    }
    await deployCommands();
    await client.login(process.env.DISCORD_TOKEN);
})();
