/* ============================================================================
   api.js  —  Ahmed Zouaghi
   Appels à l'API météo (Open-Meteo) : géocodage, météo actuelle, prévisions.
   ----------------------------------------------------------------------------
   US3 (SCRUM-31) — Prévisions sur 5 jours :
     SCRUM-32  Endpoint des prévisions + vérification du quota
     SCRUM-33  Parsing de la série sur 5 jours
     SCRUM-34  Fuseau horaire, arrondi des min / max, dates en français

   Règle d'équipe : un fichier, un responsable.
   -> Je ne touche PAS à forecast.js (Taher) ni à index.html / search.js (Ilyes).
   -> Ce fichier expose window.MeteoApi : c'est le CONTRAT avec eux.

   Fournisseur : Open-Meteo (https://open-meteo.com)
     - gratuit, SANS clé d'API : aucun secret dans le code front-end
     - quota usage non commercial : 10 000 appels / jour, 5 000 / heure,
       600 / minute
     - `timezone=auto` : les dates journalières arrivent dans le fuseau
       horaire DE LA VILLE (pas en UTC) -> pas de décalage d'un jour le soir

   Contrat exposé (window.MeteoApi) :
     getForecast(ville, nbJours = 5)
       -> Promise<Array<{
            date:        string   libellé français prêt à afficher,
                                  ex. "Aujourd'hui · jeu. 3 déc.", "Ven. 4 déc."
            dateISO:     string   "YYYY-MM-DD", date locale de la ville
            min:         number|null   °C arrondi à l'entier, null si absent
            max:         number|null   °C arrondi à l'entier, null si absent
            icone:       string   emoji (affiché en texte par forecast.js)
            description: string   ex. "Pluie modérée"
          }>>
       -> 1 à 5 jours : si l'API n'en renvoie que 4, on en renvoie 4
     getCurrentWeather(ville)
       -> Promise<{ ville, pays, temperature, icone (URL d'image), description }>
     searchCities(texte)
       -> Promise<Array<{ nom, pays, region }>>   ([] si aucune ville)
     etatQuota()
       -> { jour, appels, limite, restants }

   Erreurs (Error.message), traduites en texte par forecast.js :
     'VILLE_INTROUVABLE'  ville inconnue, saisie vide ou trop longue
     'API_INDISPONIBLE'   panne réseau, erreur HTTP, réponse illisible
     'DELAI_DEPASSE'      pas de réponse en 5 secondes
     'QUOTA_DEPASSE'      quota journalier atteint (local ou HTTP 429)
   ========================================================================== */

(function () {
  'use strict';

  /* --- Configuration ----------------------------------------------------- */

  var URL_GEOCODAGE  = 'https://geocoding-api.open-meteo.com/v1/search';
  var URL_PREVISIONS = 'https://api.open-meteo.com/v1/forecast';

  var NB_JOURS_MAX     = 5;               /* critère US3 : 5 jours, dont aujourd'hui */
  var DELAI_REQUETE_MS = 5000;            /* critère US1 : erreur après 5 s */
  var DUREE_CACHE_MS   = 10 * 60 * 1000;  /* parade « API météo » : cache de 10 min */
  var LONGUEUR_MAX     = 100;             /* même limite que le champ d'Ilyes */

  /* Quota Open-Meteo (non commercial). On garde une marge : on bloque
     nous-mêmes avant la limite officielle, pour ne jamais être coupés. */
  var QUOTA_OFFICIEL_JOUR = 10000;
  var QUOTA_JOUR          = 9000;
  var CLE_QUOTA           = 'meteoapp.quota';

  /* ======================================================================
     SCRUM-32 — Vérification du quota
     ----------------------------------------------------------------------
     Chaque requête réseau est comptée (par jour, dans le localStorage).
     - au-delà de QUOTA_JOUR : on refuse l'appel AVANT de le faire ;
     - si l'API répond 429 (trop de requêtes) : on bloque pour la journée ;
     - le cache de 10 minutes évite de recompter la même ville.
     Ordre de grandeur : 1 ville = 2 appels (géocodage + prévisions),
     la météo actuelle et les prévisions partagent le MÊME appel.
     ====================================================================== */

  var quotaMemoire = { jour: '', appels: 0 };   /* repli si localStorage bloqué */

  function jourUtc() {
    return new Date().toISOString().slice(0, 10);
  }

  function lireQuota() {
    var etat = quotaMemoire;
    try {
      var brut = window.localStorage.getItem(CLE_QUOTA);
      if (brut) { etat = JSON.parse(brut); }
    } catch (e) { /* navigation privée : on garde le compteur en mémoire */ }

    if (!etat || etat.jour !== jourUtc() || typeof etat.appels !== 'number') {
      etat = { jour: jourUtc(), appels: 0 };
    }
    return etat;
  }

  function ecrireQuota(etat) {
    quotaMemoire = etat;
    try {
      window.localStorage.setItem(CLE_QUOTA, JSON.stringify(etat));
    } catch (e) { /* idem : mémoire seulement */ }
  }

  function quotaDisponible() {
    return lireQuota().appels < QUOTA_JOUR;
  }

  function compterAppel() {
    var etat = lireQuota();
    etat.appels += 1;
    ecrireQuota(etat);
  }

  function bloquerQuotaPourLaJournee() {
    ecrireQuota({ jour: jourUtc(), appels: QUOTA_JOUR });
  }

  function etatQuota() {
    var etat = lireQuota();
    return {
      jour: etat.jour,
      appels: etat.appels,
      limite: QUOTA_JOUR,
      limiteOfficielle: QUOTA_OFFICIEL_JOUR,
      restants: Math.max(0, QUOTA_JOUR - etat.appels)
    };
  }

  /* --- Cache (10 minutes) ------------------------------------------------ */

  /* On met en cache la PROMESSE : si forecast.js demande la météo actuelle
     et les prévisions en même temps, un seul appel réseau part. */
  var cache = {};

  function depuisCache(cle, fabriquer) {
    var entree = cache[cle];
    if (entree && entree.expire > Date.now()) {
      return entree.promesse;
    }

    var promesse = fabriquer();
    cache[cle] = { expire: Date.now() + DUREE_CACHE_MS, promesse: promesse };

    /* Un échec n'est jamais gardé en cache : on pourra réessayer tout de suite */
    promesse.catch(function () {
      if (cache[cle] && cache[cle].promesse === promesse) { delete cache[cle]; }
    });
    return promesse;
  }

  /* --- Requête HTTP ------------------------------------------------------ */

  function construireUrl(base, parametres) {
    var morceaux = Object.keys(parametres).map(function (cle) {
      return encodeURIComponent(cle) + '=' + encodeURIComponent(parametres[cle]);
    });
    return base + '?' + morceaux.join('&');
  }

  function requeteJson(url) {
    if (!quotaDisponible()) {
      return Promise.reject(new Error('QUOTA_DEPASSE'));
    }
    compterAppel();

    var controleur = (typeof AbortController === 'function') ? new AbortController() : null;
    var minuteur = setTimeout(function () {
      if (controleur) { controleur.abort(); }
    }, DELAI_REQUETE_MS);

    return fetch(url, controleur ? { signal: controleur.signal } : undefined)
      .then(function (reponse) {
        if (reponse.status === 429) {
          bloquerQuotaPourLaJournee();
          throw new Error('QUOTA_DEPASSE');
        }
        if (!reponse.ok) {
          throw new Error('API_INDISPONIBLE');
        }
        return reponse.json().catch(function () {
          throw new Error('API_INDISPONIBLE');   /* réponse qui n'est pas du JSON */
        });
      })
      .then(function (json) {
        clearTimeout(minuteur);
        return json;
      }, function (erreur) {
        clearTimeout(minuteur);
        if (erreur && erreur.name === 'AbortError') { throw new Error('DELAI_DEPASSE'); }
        if (erreur && /^(QUOTA_DEPASSE|API_INDISPONIBLE)$/.test(erreur.message)) { throw erreur; }
        throw new Error('API_INDISPONIBLE');     /* panne réseau, CORS, etc. */
      });
  }

  /* --- Géocodage : nom de ville -> coordonnées -------------------------- */

  function nettoyerSaisie(texte) {
    var propre = String(texte == null ? '' : texte).replace(/\s+/g, ' ').trim();
    if (propre === '' || propre.length > LONGUEUR_MAX) { return null; }
    return propre;
  }

  function versVille(resultat) {
    return {
      nom: resultat.name,
      pays: resultat.country || '',
      region: resultat.admin1 || '',
      latitude: resultat.latitude,
      longitude: resultat.longitude
    };
  }

  function chercherVilles(texte, nombre) {
    var saisie = nettoyerSaisie(texte);
    if (!saisie) { return Promise.reject(new Error('VILLE_INTROUVABLE')); }

    var cle = 'geo|' + nombre + '|' + saisie.toLowerCase();
    return depuisCache(cle, function () {
      var url = construireUrl(URL_GEOCODAGE, {
        name: saisie, count: nombre, language: 'fr', format: 'json'
      });
      return requeteJson(url).then(function (json) {
        var resultats = (json && Array.isArray(json.results)) ? json.results : [];
        return resultats
          .filter(function (r) {
            return r && r.name && isFinite(r.latitude) && isFinite(r.longitude);
          })
          .map(versVille);
      });
    });
  }

  function localiserVille(texte) {
    return chercherVilles(texte, 1).then(function (villes) {
      if (!villes.length) { throw new Error('VILLE_INTROUVABLE'); }
      return villes[0];
    });
  }

  /* ======================================================================
     SCRUM-32 — Endpoint des prévisions
     ----------------------------------------------------------------------
     Un seul appel renvoie la météo actuelle ET les 5 jours :
       /v1/forecast?latitude=..&longitude=..
         &current=temperature_2m,weather_code,is_day
         &daily=weather_code,temperature_2m_min,temperature_2m_max
         &timezone=auto&forecast_days=5
     ====================================================================== */

  function chargerDonneesMeteo(ville) {
    var cle = 'meteo|' + Number(ville.latitude).toFixed(3) + '|' + Number(ville.longitude).toFixed(3);
    return depuisCache(cle, function () {
      var url = construireUrl(URL_PREVISIONS, {
        latitude: ville.latitude,
        longitude: ville.longitude,
        current: 'temperature_2m,weather_code,is_day',
        daily: 'weather_code,temperature_2m_min,temperature_2m_max',
        temperature_unit: 'celsius',
        timezone: 'auto',
        forecast_days: NB_JOURS_MAX
      });
      return requeteJson(url);
    });
  }

  /* --- Codes météo WMO -> emoji + description française ----------------- */

  var CODES_METEO = {
    0:  ['☀️', 'Ciel dégagé'],
    1:  ['🌤️', 'Peu nuageux'],
    2:  ['⛅', 'Partiellement nuageux'],
    3:  ['☁️', 'Couvert'],
    45: ['🌫️', 'Brouillard'],
    48: ['🌫️', 'Brouillard givrant'],
    51: ['🌦️', 'Bruine légère'],
    53: ['🌦️', 'Bruine'],
    55: ['🌦️', 'Bruine dense'],
    56: ['🌧️', 'Bruine verglaçante'],
    57: ['🌧️', 'Bruine verglaçante dense'],
    61: ['🌧️', 'Pluie faible'],
    63: ['🌧️', 'Pluie modérée'],
    65: ['🌧️', 'Pluie forte'],
    66: ['🌧️', 'Pluie verglaçante'],
    67: ['🌧️', 'Pluie verglaçante forte'],
    71: ['🌨️', 'Neige faible'],
    73: ['🌨️', 'Neige modérée'],
    75: ['❄️', 'Neige forte'],
    77: ['🌨️', 'Grains de neige'],
    80: ['🌦️', 'Averses faibles'],
    81: ['🌧️', 'Averses'],
    82: ['🌧️', 'Averses violentes'],
    85: ['🌨️', 'Averses de neige'],
    86: ['🌨️', 'Fortes averses de neige'],
    95: ['⛈️', 'Orage'],
    96: ['⛈️', 'Orage avec grêle'],
    99: ['⛈️', 'Orage avec forte grêle']
  };

  function decrireCode(code, estJour) {
    var info = CODES_METEO[code];
    if (!info) { return { icone: '', description: '' }; }
    /* Nuit + ciel dégagé : une lune plutôt qu'un soleil */
    if (code === 0 && estJour === false) { return { icone: '🌙', description: 'Ciel dégagé' }; }
    return { icone: info[0], description: info[1] };
  }

  /* L'élément <img id="meteo-icone"> d'Ilyes attend une URL : on emballe
     l'emoji dans une petite image SVG, sans aucun fichier à télécharger. */
  function emojiEnImage(emoji) {
    if (!emoji) { return ''; }
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
              '<text x="50" y="54" font-size="80" text-anchor="middle" ' +
              'dominant-baseline="middle">' + emoji + '</text></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  /* ======================================================================
     SCRUM-34 — Fuseau horaire, arrondi, dates en français
     ----------------------------------------------------------------------
     - Fuseau : grâce à `timezone=auto`, daily.time contient des dates
       "YYYY-MM-DD" DÉJÀ locales à la ville. On ne les passe JAMAIS dans
       `new Date("YYYY-MM-DD")` (interprété en UTC, puis affiché dans le
       fuseau du navigateur -> décalage d'un jour). On découpe la chaîne.
     - « Aujourd'hui » = la date du jour DANS LA VILLE, calculée avec
       utc_offset_seconds renvoyé par l'API (Tokyo n'a pas la même date
       que Tunis à 23 h).
     - Arrondi : °C arrondi à l'entier ; valeur absente -> null (jamais NaN).
     - Libellés : tables françaises fixes, identiques sur tous les navigateurs.
     ====================================================================== */

  var JOURS_FR = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
  var MOIS_FR  = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin',
                  'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

  function decouperDateIso(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    if (!m) { return null; }
    var annee = Number(m[1]), mois = Number(m[2]), jour = Number(m[3]);
    var d = new Date(Date.UTC(annee, mois - 1, jour));
    /* Rejette les dates impossibles (ex. 2026-02-31) */
    if (d.getUTCFullYear() !== annee || d.getUTCMonth() !== mois - 1 || d.getUTCDate() !== jour) {
      return null;
    }
    return { annee: annee, mois: mois, jour: jour, jourSemaine: d.getUTCDay() };
  }

  /** "2026-12-04" -> "Ven. 4 déc." (aucune conversion de fuseau) */
  function libelleDateFr(iso) {
    var p = decouperDateIso(iso);
    if (!p) { return null; }
    var texte = JOURS_FR[p.jourSemaine] + ' ' + p.jour + ' ' + MOIS_FR[p.mois - 1];
    return texte.charAt(0).toUpperCase() + texte.slice(1);
  }

  /** Date du jour "YYYY-MM-DD" dans la ville, à partir de son décalage UTC */
  function aujourdhuiDansLaVille(decalageSecondes, maintenantMs) {
    var maintenant = (typeof maintenantMs === 'number') ? maintenantMs : Date.now();
    var decalage = isFinite(decalageSecondes) ? Number(decalageSecondes) : 0;
    return new Date(maintenant + decalage * 1000).toISOString().slice(0, 10);
  }

  /** °F -> °C si l'API renvoyait une autre unité ; unité absente = °C */
  function versCelsius(valeur, unite) {
    if (unite && /F/i.test(unite)) { return (valeur - 32) * 5 / 9; }
    return valeur;
  }

  /** Arrondi à l'entier ; null / '' / NaN -> null */
  function arrondirTemperature(valeur, unite) {
    if (valeur === null || valeur === undefined || valeur === '') { return null; }
    var n = Number(valeur);
    if (!isFinite(n)) { return null; }
    var arrondi = Math.round(versCelsius(n, unite));
    return arrondi === 0 ? 0 : arrondi;   /* évite "-0 °C" */
  }

  /* ======================================================================
     SCRUM-33 — Parsing de la série sur 5 jours
     ----------------------------------------------------------------------
     La réponse « prévisions » n'a pas la même forme que la météo actuelle :
     ce n'est pas un objet mais des tableaux PARALLÈLES :
       daily.time               ["2026-12-03", "2026-12-04", ...]
       daily.temperature_2m_min [11.2, 9.8, null, ...]
       daily.temperature_2m_max [18.6, 17.1, 16.0, ...]
       daily.weather_code       [3, 61, 0, ...]
     On les recombine en une ligne par jour, en vérifiant tout :
       - pas de bloc `daily` / pas de tableau `time` -> erreur API_INDISPONIBLE
       - tableaux de longueurs différentes -> valeur manquante = null
       - date illisible -> jour ignoré (pas de ligne vide)
       - jours passés (avant aujourd'hui dans la ville) -> ignorés
       - plus de 5 jours -> on garde les 5 premiers
       - moins de 5 jours -> on renvoie ce qu'il y a (4 jours = 4 lignes)
       - min > max (donnée incohérente) -> on les remet dans l'ordre
     ====================================================================== */

  function valeurA(tableau, i) {
    return (Array.isArray(tableau) && i < tableau.length) ? tableau[i] : null;
  }

  /**
   * @param {Object} reponse   JSON brut de /v1/forecast
   * @param {number} nbJours   nombre de jours voulus (1 à 5)
   * @param {number} [maintenantMs]  horloge injectable (tests)
   * @returns {Array} jours prêts pour forecast.js
   */
  function parserPrevisions(reponse, nbJours, maintenantMs) {
    var daily = reponse && reponse.daily;
    if (!daily || !Array.isArray(daily.time)) {
      throw new Error('API_INDISPONIBLE');
    }

    var unites = reponse.daily_units || {};
    var limite = Math.min(Math.max(parseInt(nbJours, 10) || NB_JOURS_MAX, 1), NB_JOURS_MAX);
    var aujourdhui = aujourdhuiDansLaVille(reponse.utc_offset_seconds, maintenantMs);
    var jours = [];

    for (var i = 0; i < daily.time.length && jours.length < limite; i++) {
      var iso = daily.time[i];
      var libelle = libelleDateFr(iso);
      if (!libelle) { continue; }          /* date illisible */
      if (iso < aujourdhui) { continue; }  /* jour déjà passé dans la ville */

      var min = arrondirTemperature(valeurA(daily.temperature_2m_min, i), unites.temperature_2m_min);
      var max = arrondirTemperature(valeurA(daily.temperature_2m_max, i), unites.temperature_2m_max);
      if (min !== null && max !== null && min > max) {
        var tmp = min; min = max; max = tmp;
      }

      var code = valeurA(daily.weather_code, i);
      var meteo = decrireCode(code === null ? null : Number(code), true);

      jours.push({
        date: (iso === aujourdhui) ? 'Aujourd’hui · ' + libelle.toLowerCase() : libelle,
        dateISO: iso,
        min: min,
        max: max,
        icone: meteo.icone,
        description: meteo.description
      });
    }

    return jours;
  }

  /* --- Météo actuelle (US1) : même réponse, bloc `current` --------------- */

  function parserMeteoActuelle(reponse, ville) {
    var actuel = reponse && reponse.current;
    if (!actuel) { throw new Error('API_INDISPONIBLE'); }

    var unites = reponse.current_units || {};
    var brute = actuel.temperature_2m;
    var temperature = (brute === null || brute === undefined || !isFinite(Number(brute)))
      ? null
      : versCelsius(Number(brute), unites.temperature_2m);
    var meteo = decrireCode(Number(actuel.weather_code), actuel.is_day !== 0);

    return {
      ville: ville.nom,
      pays: ville.pays,
      temperature: temperature,          /* forecast.js arrondit à l'entier */
      icone: emojiEnImage(meteo.icone),
      description: meteo.description
    };
  }

  /* --- Fonctions publiques ----------------------------------------------- */

  function getForecast(ville, nbJours) {
    return localiserVille(ville).then(function (lieu) {
      return chargerDonneesMeteo(lieu).then(function (reponse) {
        return parserPrevisions(reponse, nbJours);
      });
    });
  }

  function getCurrentWeather(ville) {
    return localiserVille(ville).then(function (lieu) {
      return chargerDonneesMeteo(lieu).then(function (reponse) {
        return parserMeteoActuelle(reponse, lieu);
      });
    });
  }

  function searchCities(texte) {
    if (!nettoyerSaisie(texte)) { return Promise.resolve([]); }
    return chercherVilles(texte, 10).then(function (villes) {
      return villes.map(function (v) {
        return { nom: v.nom, pays: v.pays, region: v.region };
      });
    });
  }

  window.MeteoApi = {
    getForecast: getForecast,
    getCurrentWeather: getCurrentWeather,
    searchCities: searchCities,
    etatQuota: etatQuota,

    /* Fonctions pures exposées pour les tests du QA (Abdelraouf) */
    _interne: {
      parserPrevisions: parserPrevisions,
      libelleDateFr: libelleDateFr,
      aujourdhuiDansLaVille: aujourdhuiDansLaVille,
      arrondirTemperature: arrondirTemperature
    }
  };

})();
