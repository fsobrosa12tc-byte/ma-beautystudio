import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const PROJECT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const ENV_LOCAL_PATH = path.join(PROJECT_DIR, '.env.local');

if (fs.existsSync(ENV_LOCAL_PATH)) {
  const envContent = fs.readFileSync(ENV_LOCAL_PATH, 'utf8');
  for (const line of envContent.split(/\r?\n/)) {
    if (!line || /^\s*#/.test(line)) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[line.slice(0, eqIdx).trim()] = val;
  }
}

const requireFromProject = createRequire(path.join(PROJECT_DIR, 'package.json'));
const { createClient } = requireFromProject('@supabase/supabase-js');
const { google: googleapis } = requireFromProject('googleapis');

const CLIENT_NAME = 'Andrezza Ferraz';
const CLIENT_PHONE = '5555991316463';
const SERVICE_SLUG = 'manutencao-especializada';
const SERVICE_NAME = 'Manutenção Especializada';
const DURATION_MINUTES = 90;
const START_ISO_BR = '2026-12-09T15:00:00-03:00';
const END_ISO_BR = '2026-12-09T16:30:00-03:00';
const TIMEZONE = process.env.GOOGLE_CALENDAR_TIMEZONE || 'America/Sao_Paulo';

async function main() {
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );

  const auth = new googleapis.auth.JWT({
    email: process.env.GOOGLE_CLIENT_EMAIL,
    key: (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    scopes: ['https://www.googleapis.com/auth/calendar'],
  });
  const calendar = googleapis.calendar({ version: 'v3', auth });
  const calendarId = process.env.GOOGLE_CALENDAR_ID;

  if (!calendarId) throw new Error('GOOGLE_CALENDAR_ID não configurado.');

  const startUtc = new Date(START_ISO_BR);
  const endUtc = new Date(END_ISO_BR);

  // 1. Localiza ou cadastra cliente Andrezza Ferraz
  let clienteId;
  const { data: existingClient } = await supabase
    .from('clientes')
    .select('id, nome')
    .eq('telefone', CLIENT_PHONE)
    .maybeSingle();

  if (existingClient) {
    clienteId = existingClient.id;
    if (existingClient.nome !== CLIENT_NAME) {
      await supabase.from('clientes').update({ nome: CLIENT_NAME }).eq('id', clienteId);
    }
  } else {
    const { data: createdClient, error: errClient } = await supabase
      .from('clientes')
      .insert({ nome: CLIENT_NAME, telefone: CLIENT_PHONE })
      .select('id')
      .single();
    if (errClient || !createdClient) throw new Error(`Erro ao inserir cliente: ${errClient?.message}`);
    clienteId = createdClient.id;
  }

  // 2. Localiza serviço Manutenção Especializada
  const { data: servico, error: errSrv } = await supabase
    .from('servicos')
    .select('id, nome, duracao_minutos')
    .eq('slug', SERVICE_SLUG)
    .single();
  if (errSrv || !servico) throw new Error(`Serviço ${SERVICE_SLUG} não encontrado: ${errSrv?.message}`);

  // 3. Verifica idempotência no Supabase (se já existe agendamento confirmado às 15:00 de 09/12/2026)
  const { data: existingBooking } = await supabase
    .from('agendamentos')
    .select('id, google_event_id, status')
    .eq('cliente_id', clienteId)
    .eq('data_hora_inicio', startUtc.toISOString())
    .neq('status', 'cancelado')
    .maybeSingle();

  // 4. Verifica idempotência no Google Calendar
  const eventsRes = await calendar.events.list({
    calendarId,
    timeMin: startUtc.toISOString(),
    timeMax: endUtc.toISOString(),
    singleEvents: true,
  });

  let googleEvent = (eventsRes.data.items || []).find(
    (e) =>
      e.status !== 'cancelled' &&
      (e.id === existingBooking?.google_event_id ||
        /andrezza/i.test(`${e.summary || ''} ${e.description || ''}`))
  );

  if (!googleEvent) {
    const inserted = await calendar.events.insert({
      calendarId,
      requestBody: {
        summary: `MA Studio: ${servico.nome} - ${CLIENT_NAME}`,
        description: [
          `Procedimento: ${servico.nome}`,
          `Cliente: ${CLIENT_NAME}`,
          `Telefone/WhatsApp: ${CLIENT_PHONE}`,
          `Local: MA Studio Beauty (Manoel Viana/RS)`,
          `Agendado via: Dorothy IA (Seed Idempotente)`,
        ].join('\n'),
        location: `MA Studio Beauty, ${process.env.SALON_ADDRESS || 'Manoel Viana, RS - Brasil'}`,
        start: { dateTime: startUtc.toISOString(), timeZone: TIMEZONE },
        end: { dateTime: endUtc.toISOString(), timeZone: TIMEZONE },
      },
    });
    googleEvent = inserted.data;
    console.log('✓ Evento criado no Google Calendar:', googleEvent.id, googleEvent.htmlLink);
  } else {
    console.log('• Evento já existia no Google Calendar:', googleEvent.id);
  }

  if (!existingBooking) {
    const { data: insertedBooking, error: errAg } = await supabase
      .from('agendamentos')
      .insert({
        cliente_id: clienteId,
        servico_id: servico.id,
        google_event_id: googleEvent.id || null,
        data_hora_inicio: startUtc.toISOString(),
        data_hora_fim: endUtc.toISOString(),
        status: 'confirmado',
        observacoes: 'Agendamento confirmado com Dorothy (09/12/2026 15:00)',
      })
      .select('id, status, data_hora_inicio, data_hora_fim, google_event_id')
      .single();

    if (errAg || !insertedBooking) {
      throw new Error(`Erro ao inserir agendamento no Supabase: ${errAg?.message}`);
    }
    console.log('✓ Agendamento gravado no Supabase:', insertedBooking.id);
  } else {
    if (!existingBooking.google_event_id && googleEvent.id) {
      await supabase
        .from('agendamentos')
        .update({ google_event_id: googleEvent.id })
        .eq('id', existingBooking.id);
    }
    console.log('• Agendamento já existia no Supabase:', existingBooking.id);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        cliente: CLIENT_NAME,
        telefone: CLIENT_PHONE,
        servico: SERVICE_NAME,
        duracaoMinutos: DURATION_MINUTES,
        inicio: START_ISO_BR,
        fim: END_ISO_BR,
        googleEventId: googleEvent.id,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('ERRO NO SEED:', err);
  process.exit(1);
});
