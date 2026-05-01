require('dotenv').config();
const { Client, GatewayIntentBits, ChannelType, EmbedBuilder } = require('discord.js');
const admin = require('firebase-admin');

// Inicialização do Firebase Admin
let db;
let settings = {}; // Configurações do servidor

try {
  admin.initializeApp({
    credential: admin.credential.cert(require('./firebase-service-account.json'))
  });
  db = admin.firestore();
  console.log("Firebase Admin conectado com sucesso!");
} catch (e) {
  console.error("Erro ao inicializar Firebase Admin:", e);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

// Map para rastrear quando o usuário ficou online
const onlineSince = new Map();

// Map para rastrear usuários em canais de voz
const voiceActive = new Map();

// Função para sincronizar voiceActive com Firebase
async function syncVoiceActiveToFirebase() {
  if (!db) return;
  
  try {
    const usersArray = Array.from(voiceActive.keys());
    const inCallUsers = usersArray.map((userId) => {
      const userData = voiceActive.get(userId);
      return {
        userId: userId,
        userName: userData?.userName || 'Usuário',
        channelId: userData?.channelId,
        channelName: userData?.channelName || 'Canal',
        guildId: userData?.guildId,
        joinedAt: userData?.joinedAt || Date.now()
      };
    });
    
    await db.collection('status').doc('voiceActive').set({
      users: inCallUsers,
      lastUpdate: admin.firestore.FieldValue.serverTimestamp(),
      count: inCallUsers.length
    }, { merge: true });
    
    console.log(`[SYNC] Atualizado status de voz: ${inCallUsers.length} usuários em call`);
  } catch (e) {
    console.error("Erro ao sincronizar voiceActive com Firebase:", e);
  }
}

// Carregar configurações do Firebase
async function loadSettings() {
  if (!db) return;
  try {
    const docSnap = await db.collection('config').doc('server').get();
    if (docSnap.exists) {
      settings = docSnap.data();
      console.log("Configurações carregadas do Firebase");
    }
  } catch (e) {
    console.log("Usando configurações padrão");
  }
}

// Atualizar configurações periodicamente
setInterval(async () => {
  await loadSettings();
}, 60000); // A cada minuto

client.once('ready', async () => {
  console.log(`Bot logado como ${client.user.tag}`);
  
  // Carregar configurações iniciais
  await loadSettings();
  
  // Verificar canais de voz ativos ao iniciar
  client.guilds.cache.forEach(async (guild) => {
    try {
      const voiceChannels = guild.channels.cache.filter(c => c.type === 2); // Canal de voz
      voiceChannels.forEach(channel => {
        if (channel.members.size > 0) {
          channel.members.forEach(member => {
            if (!member.user.bot) {
              voiceActive.set(member.id, {
                userId: member.id,
                userName: member.user.username,
                channelId: channel.id,
                channelName: channel.name,
                guildId: guild.id,
                joinedAt: Date.now()
              });
            }
          });
        }
      });
    } catch (e) {
      console.error("Erro ao verificar canais de voz:", e);
    }
  });
  
  // Sincronizar com Firebase após verificar canais
  setTimeout(async () => {
    await syncVoiceActiveToFirebase();
  }, 2000);
});

// Escutar mudanças de presença (Online/Offline)
client.on('presenceUpdate', async (oldPresence, newPresence) => {
  if (!newPresence) return;
  const userId = newPresence.userId;
  const status = newPresence.status;
  const oldStatus = oldPresence ? oldPresence.status : 'offline';

  if (oldStatus === 'offline' && status !== 'offline') {
    // Usuário ficou online
    onlineSince.set(userId, Date.now());
    
    if (db) {
      try {
        await db.collection('users').doc(userId).set({
          status: 'online',
          ultimaVezOnline: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        
        await db.collection('logs').add({
          type: 'online',
          userId: userId,
          userName: newPresence.user ? newPresence.user.username : 'Desconhecido',
          action: 'Ficou online',
          timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
      } catch (e) {
        console.error("Erro ao salvar log de online", e);
      }
    }
  } else if (oldStatus !== 'offline' && status === 'offline') {
    // Usuário ficou offline
    const startTime = onlineSince.get(userId);
    if (startTime) {
      const durationMs = Date.now() - startTime;
      const durationHours = durationMs / (1000 * 60 * 60);
      onlineSince.delete(userId);

      console.log(`Usuário ${userId} esteve online por ${durationHours.toFixed(2)} horas.`);
      
      // Salvar no Firebase (se estivesse inicializado)
      if (db) {
        const userRef = db.collection('users').doc(userId);
        try {
          // Incrementa o tempo online
          await userRef.set({
            tempoOnlineHoras: admin.firestore.FieldValue.increment(durationHours),
            nome: newPresence.user ? newPresence.user.username : 'Desconhecido',
            ultimaVezOnline: admin.firestore.FieldValue.serverTimestamp(),
            status: 'offline'
          }, { merge: true });
          
          // Adicionar log de atividade
          await db.collection('logs').add({
            type: 'offline',
            userId: userId,
            userName: newPresence.user ? newPresence.user.username : 'Desconhecido',
            action: `Ficou offline após ${durationHours.toFixed(1)} horas`,
            duration: durationHours,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
          });
        } catch (e) {
          console.error("Erro ao salvar no Firestore", e);
        }
      }
    }
  }
});

// Escutar mudanças de estado de voz (Logins em canais de voz)
client.on('voiceStateUpdate', async (oldState, newState) => {
  // Se o usuário entrou em um canal de voz (não estava e agora está)
  if (!oldState.channelId && newState.channelId) {
    const userId = newState.member.user.id;
    const userName = newState.member.user.username;
    const channelName = newState.channel ? newState.channel.name : 'Canal de Voz';
    console.log(`Usuário ${userId} conectou no canal de voz.`);

    // Rastrear usuário em call
    voiceActive.set(userId, {
      userId: userId,
      userName: userName,
      channelId: newState.channelId,
      channelName: channelName,
      guildId: newState.guild.id,
      joinedAt: Date.now()
    });

    // SINCRONIZAR COM FIREBASE IMEDIATAMENTE
    await syncVoiceActiveToFirebase();

    if (db) {
      const userRef = db.collection('users').doc(userId);
      try {
        await userRef.set({
          logins: admin.firestore.FieldValue.increment(1),
          nome: newState.member.user.username,
          lastVoiceChannel: channelName,
          ultimaVezOnline: admin.firestore.FieldValue.serverTimestamp(),
          status: 'online',
          inCall: true,
          callChannel: channelName
        }, { merge: true });
        
        // Adicionar log de atividade
        await db.collection('logs').add({
          type: 'voice',
          userId: userId,
          userName: newState.member.user.username,
          action: `Entrou no canal de voz: ${channelName}`,
          channel: channelName,
          timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
      } catch (e) {
        console.error("Erro ao salvar no Firestore", e);
      }
    }
  }
  
  // Se o usuário saiu de um canal de voz
  if (oldState.channelId && !newState.channelId) {
    const userId = newState.member.user.id;
    const channelName = oldState.channel ? oldState.channel.name : 'Canal de Voz';
    
    // Remover do tracking de call
    voiceActive.delete(userId);
    
    // SINCRONIZAR COM FIREBASE IMEDIATAMENTE
    await syncVoiceActiveToFirebase();
    
    if (db) {
      try {
        // Atualizar status do usuário
        await db.collection('users').doc(userId).set({
          inCall: false,
          callChannel: null
        }, { merge: true });
        
        await db.collection('logs').add({
          type: 'voice_leave',
          userId: userId,
          userName: newState.member.user.username,
          action: `Saiu do canal de voz: ${channelName}`,
          channel: channelName,
          timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
      } catch (e) {
        console.error("Erro ao salvar log", e);
      }
    }
  }
});

// Escutar novo membro
client.on('guildMemberAdd', async (member) => {
  console.log(`Novo membro: ${member.user.tag}`);
  
  if (db) {
    try {
      await db.collection('users').doc(member.id).set({
        nome: member.user.username,
        dataEntrada: admin.firestore.FieldValue.serverTimestamp(),
        status: 'online'
      }, { merge: true });
      
      await db.collection('logs').add({
        type: 'join',
        userId: member.id,
        userName: member.user.username,
        action: 'Entrou no servidor',
        timestamp: admin.firestore.FieldValue.serverTimestamp()
      });
    } catch (e) {
      console.error("Erro ao salvar novo membro", e);
    }
  }
});

// Escutar membro que sai
client.on('guildMemberRemove', async (member) => {
  console.log(`Membro saiu: ${member.user.tag}`);
  
  if (db) {
    try {
      await db.collection('logs').add({
        type: 'leave',
        userId: member.id,
        userName: member.user.username,
        action: 'Saiu do servidor',
        timestamp: admin.firestore.FieldValue.serverTimestamp()
      });
    } catch (e) {
      console.error("Erro ao salvar log de saída", e);
    }
  }
});

// Escutar alterações de membros no servidor
client.on('guildMemberUpdate', async (oldMember, newMember) => {
  // Exemplo: Detectar mudança de cargo
  if (oldMember.roles.cache.size !== newMember.roles.cache.size) {
    console.log(`Cargos alterados para o usuário ${newMember.user.tag}`);
    
    if (db) {
      try {
        // Encontrar cargo adicionado ou removido
        const oldRoles = Array.from(oldMember.roles.cache.keys());
        const newRoles = Array.from(newMember.roles.cache.keys());
        const addedRoles = newRoles.filter(r => !oldRoles.includes(r));
        const removedRoles = oldRoles.filter(r => !newRoles.includes(r));
        
        let roleAction = '';
        if (addedRoles.length > 0) {
          const role = newMember.guild.roles.cache.get(addedRoles[0]);
          roleAction = `Recebeu o cargo: ${role ? role.name : 'Desconhecido'}`;
        } else if (removedRoles.length > 0) {
          const role = oldMember.guild.roles.cache.get(removedRoles[0]);
          roleAction = `Perdeu o cargo: ${role ? role.name : 'Desconhecido'}`;
        }
        
        await db.collection('logs').add({
          type: 'role',
          userId: newMember.id,
          userName: newMember.user.username,
          action: roleAction,
          timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
      } catch (e) {
        console.error("Erro ao salvar log", e);
      }
    }
  }
});

// Atualizar lista de usuários em call a cada 30 segundos
setInterval(async () => {
  if (!db) return;
  
  try {
    // Validar mapa voiceActive contra estado real do Discord
    for (const [userId, userData] of voiceActive.entries()) {
      const guild = client.guilds.cache.get(userData.guildId);
      if (!guild) {
        voiceActive.delete(userId);
        continue;
      }
      
      const member = await guild.members.fetch(userId).catch(() => null);
      if (!member || !member.voice.channelId) {
        // Usuário não está mais em call
        voiceActive.delete(userId);
      }
    }
    
    // Sincronizar mapa voiceActive com Firebase a cada 30s como fallback
    await syncVoiceActiveToFirebase();
  } catch (e) {
    console.error("Erro ao sincronizar estado de voz:", e);
  }
}, 30000);

// Atualizar status dos membros a cada 30 segundos
setInterval(async () => {
  if (!db) return;
  
  try {
    // Buscar membros online diretamente do Discord
    let onlineMembers = [];
    client.guilds.cache.forEach(guild => {
      guild.members.cache.forEach(member => {
        if (!member.user.bot && member.presence?.status === 'online') {
          onlineMembers.push({
            userId: member.id,
            userName: member.user.username,
            status: 'online'
          });
        }
      });
    });
    
    // Atualizar status geral do servidor
    await db.collection('status').doc('serverStatus').set({
      onlineMembers: onlineMembers.length,
      lastUpdate: admin.firestore.FieldValue.serverTimestamp(),
      timestamp: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  } catch (e) {
    // Silencioso
  }
}, 30000);

// Limpar dados de voz quando bot desconecta
client.on('shardDisconnect', async () => {
  console.log("Bot desconectado - limpando dados de voz...");
  if (db) {
    try {
      await db.collection('status').doc('voiceActive').set({
        users: [],
        lastUpdate: admin.firestore.FieldValue.serverTimestamp(),
        count: 0,
        status: 'disconnected'
      }, { merge: true });
    } catch (e) {
      console.error("Erro ao limpar dados de voz:", e);
    }
  }
  voiceActive.clear();
});

client.login(process.env.DISCORD_TOKEN);

// Fake HTTP Server para manter o bot online no Render
const http = require('http');
http.createServer((req, res) => {
  res.write('Bot do Discord est� online!');
  res.end();
}).listen(process.env.PORT || 3000, () => {
  console.log('Servidor HTTP rodando para o Render');
});

