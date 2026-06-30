// netlify/functions/lusha-scan.js
//
// Server-side proxy for Lusha's Prospecting API.
// Keeps your Lusha API key out of the browser — the CRM frontend calls THIS
// function, this function calls Lusha, never the other way around.
//
// Required env var (set in Netlify dashboard -> Site settings -> Environment variables):
//   LUSHA_API_KEY = your Lusha API key
//
// IMPORTANT: Verify the exact endpoint paths/payload shapes against Lusha's
// current API docs (https://docs.lusha.com) before going live — API surfaces
// shift, and this was written from the prospecting tool schema, not a live
// REST spec pull. Treat the URLs/fields below as a strong starting point,
// not gospel. Test with one scan and inspect the raw Lusha response if
// anything 400s.

const LUSHA_BASE = 'https://api.lusha.com';

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  const apiKey = process.env.LUSHA_API_KEY;
  if (!apiKey) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'LUSHA_API_KEY not configured on server' }) };
  }

  let payload;
  try {
    payload = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  }

  const { industry, location, role, keywords } = payload;
  if (!industry) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'industry is required' }) };
  }

  const lushaHeaders = {
    'Content-Type': 'application/json',
    'api_key': apiKey,
  };

  // Role -> job title mapping. Extend as needed.
  const roleTitleMap = {
    'Purchase Manager': ['Procurement Head', 'Purchase Manager', 'Sourcing Manager', 'Head of Procurement'],
    'Founder/CEO': ['Founder', 'Co-Founder', 'CEO', 'Managing Director'],
    'Operations': ['Head of Operations', 'Operations Manager', 'COO', 'Supply Chain Head'],
    'Marketing': ['Head of Marketing', 'Brand Manager', 'CMO'],
  };
  const jobTitles = roleTitleMap[role] || [role || 'Founder'];

  try {
    // 1. Find companies matching the industry/location via free-text search.
    const companySearchRes = await fetch(`${LUSHA_BASE}/prospecting/company/search`, {
      method: 'POST',
      headers: lushaHeaders,
      body: JSON.stringify({
        pages: { page: 0, size: 8 },
        filters: {
          locations: location ? [{ country: location }] : undefined,
          companies: {
            sizes: [{ min: 11, max: 200 }],
          },
        },
        searchText: keywords ? `${industry} ${keywords}` : industry,
      }),
    });

    if (!companySearchRes.ok) {
      const errText = await companySearchRes.text();
      return { statusCode: 502, headers, body: JSON.stringify({ error: 'Lusha company search failed', detail: errText }) };
    }
    const companyData = await companySearchRes.json();
    const companies = (companyData.data || companyData.results || []).slice(0, 8);
    const companyIds = companies.map((c) => c.id).filter(Boolean);

    if (!companyIds.length) {
      return { statusCode: 200, headers, body: JSON.stringify([]) };
    }

    // 2. Find decision-maker contacts at those companies.
    const contactSearchRes = await fetch(`${LUSHA_BASE}/prospecting/contact/search`, {
      method: 'POST',
      headers: lushaHeaders,
      body: JSON.stringify({
        pages: { page: 0, size: 20 },
        filters: {
          companies: { ids: companyIds },
          contacts: { jobTitles },
        },
      }),
    });

    if (!contactSearchRes.ok) {
      const errText = await contactSearchRes.text();
      return { statusCode: 502, headers, body: JSON.stringify({ error: 'Lusha contact search failed', detail: errText }) };
    }
    const contactData = await contactSearchRes.json();
    let contacts = (contactData.data || contactData.results || []);

    // Take the best contact per company (first match), cap at 6 total.
    const seenCompanies = new Set();
    contacts = contacts.filter((ct) => {
      const cid = ct.company?.id || ct.companyId;
      if (seenCompanies.has(cid)) return false;
      seenCompanies.add(cid);
      return true;
    }).slice(0, 6);

    if (!contacts.length) {
      return { statusCode: 200, headers, body: JSON.stringify([]) };
    }

    // 3. Reveal emails for the shortlist.
    const enrichRes = await fetch(`${LUSHA_BASE}/prospecting/contact/enrich`, {
      method: 'POST',
      headers: lushaHeaders,
      body: JSON.stringify({
        ids: contacts.map((c) => c.id),
        reveal: ['emails'],
      }),
    });

    if (!enrichRes.ok) {
      const errText = await enrichRes.text();
      return { statusCode: 502, headers, body: JSON.stringify({ error: 'Lusha contact enrich failed', detail: errText }) };
    }
    const enrichData = await enrichRes.json();
    const enriched = enrichData.data || enrichData.results || [];

    // 4. Shape into the format the CRM frontend expects.
    const out = enriched
      .map((ct) => {
        const email = ct.emails?.[0]?.email;
        if (!email) return null;
        const company = companies.find((c) => c.id === (ct.company?.id || ct.companyId));
        return {
          company: company?.name || ct.company?.name || 'Unknown',
          contact_name: `${ct.firstName || ''} ${ct.lastName || ''}`.trim(),
          title: ct.jobTitle?.title || role,
          email,
          city: ct.location?.city || '',
          linkedin: ct.socialLinks?.linkedin || '',
          reason: `Verified via Lusha — matches ${industry} in ${location || 'target geography'}`,
        };
      })
      .filter(Boolean);

    return { statusCode: 200, headers, body: JSON.stringify(out) };
  } catch (err) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Unexpected server error', detail: String(err) }) };
  }
};
