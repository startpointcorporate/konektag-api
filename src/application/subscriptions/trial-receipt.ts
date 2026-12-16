import { escapeHtml } from '../public-forms/guards.ts';

export function trialReceipt(request: { plan_name: string; domain: string }, locale: 'fr' | 'en') {
  const en = locale === 'en';
  const subject = en ? 'Konektag — We received your trial site request'
    : 'Konektag — Nous avons reçu votre demande de site d’essai';
  const html = [
    '<p>' + (en ? 'Hello,' : 'Bonjour,') + '</p>',
    '<p>' + (en ? 'We received your request for a Konektag trial site.'
      : 'Nous avons bien reçu votre demande de création d’un site d’essai Konektag.') + '</p>',
    '<p><strong>' + (en ? 'Selected plan' : 'Offre choisie') + '</strong> — ' + escapeHtml(request.plan_name) + '<br>',
    '<strong>' + (en ? 'Requested address' : 'Adresse demandée') + '</strong> — ' + escapeHtml(request.domain) + '</p>',
    '<p>' + (en ? 'To track setup, sign in to Konektag and open My account. Your sign-in link will appear under My environment when the site is ready.'
      : 'Pour suivre la préparation du site, connectez-vous à Konektag et ouvrez « Mon compte ». Le lien de connexion apparaîtra dans « Mon environnement » dès que le site sera prêt.') + '</p>',
    '<p>' + (en ? 'The Konektag team' : 'L’équipe Konektag') + '</p>',
  ].join('');
  return { subject, html };
}

export function trialReady(domain: string, login: string, locale: 'fr' | 'en') {
  const en = locale === 'en';
  const subject = en ? 'Your Konektag trial site is ready' : 'Votre site d’essai Konektag est prêt';
  const url = 'https://' + escapeHtml(domain) + '/';
  const html = [
    '<p>' + (en ? 'Hello,' : 'Bonjour,') + '</p>',
    '<p>' + subject + '.</p>',
    '<p><a href="' + url + '">' + url + '</a></p>',
    '<p><strong>' + (en ? 'Administrator login' : 'Identifiant administrateur') + '</strong> — ' + escapeHtml(login) + '</p>',
    '<p><a href="' + url + 'login">' + (en ? 'Sign in to my site' : 'Me connecter à mon site') + '</a></p>',
    '<p>' + (en ? 'The Konektag team' : 'L’équipe Konektag') + '</p>',
  ].join('');
  return { subject, html };
}
