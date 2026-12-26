const providers = {
  'ipapi.co': {
    url: (ip) => `https://ipapi.co/${ip}/json/`,
    country: (geoData) => geoData.country
  },
  'internetdata.io': {
    url: (ip) => `https://api.internetdata.io/${ip}`,
    country: (geoData) => geoData.location?.country
  },
  'ip2location.io': {
    url: (ip) => `https://api.ip2location.io/?ip=${encodeURIComponent(ip)}`,
    country: (geoData) => geoData.country_code
  }
};

// Where the country comes from, one of the providers above.
const provider = 'ipapi.co';

function plugin() {
  return {
    order: 5,
    name: 'ipCountry',
    module: '',
    execute: async (input, globals) => {
      try {
        let geoData = JSON.parse(await globals.redis.get(`ipCountry - ${provider} - ${input.ip}`));
        if (!geoData) {
          const geoResponse = await fetch(providers[provider].url(input.ip), { signal: AbortSignal.timeout(5000) });
          // Refused or rate limited: ask again next time instead of keeping it an hour.
          if (!geoResponse.ok) throw new Error(`${provider} answered ${geoResponse.status}`);
          geoData = await geoResponse.json();
          await globals.redis.set(`ipCountry - ${provider} - ${input.ip}`, JSON.stringify(geoData), { EX: 3600 });
        }
        return !geoData.error && providers[provider].country(geoData) === "US";
        
      } catch (error) {
        globals.logger.error('Error executing ipCountry plugin', error);
        return false;
      }
    }
  };
}

export default plugin;
