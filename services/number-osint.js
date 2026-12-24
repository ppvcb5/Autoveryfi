const { parsePhoneNumberFromString, getCountries, getCountryCallingCode } = require('libphonenumber-js/max');
const ct = require('countries-and-timezones');

const regionNames = typeof Intl !== 'undefined' && Intl.DisplayNames
    ? new Intl.DisplayNames(['en'], { type: 'region' })
    : null;

function getFlagEmoji(countryCode) {
    if (!countryCode || countryCode.length !== 2) return '🌐';
    const codePoints = countryCode
        .toUpperCase()
        .split('')
        .map(char => 127397 + char.charCodeAt(0));
    return String.fromCodePoint(...codePoints);
}

// Operator prefix lookup for high-accuracy carrier/network identification
// Covers Bangladesh, India, Pakistan, UK, UAE, Saudi Arabia, Malaysia, Singapore, Indonesia, Turkey, Nigeria, Egypt, etc.
const CARRIER_PREFIXES = {
    BD: [
        { prefixes: ['13', '17'], carrier: 'Grameenphone (GP)', network: '4G / LTE / 3G / 2G' },
        { prefixes: ['14', '19'], carrier: 'Banglalink (VEON)', network: '4G / LTE / 3G / 2G' },
        { prefixes: ['15'], carrier: 'Teletalk Bangladesh', network: '4G / 3G / 2G (State-owned)' },
        { prefixes: ['16', '18'], carrier: 'Robi Axiata (Robi / Airtel)', network: '4G / LTE / 3G / 2G' },
        { prefixes: ['11'], carrier: 'Citycell (Legacy / Inactive CDMA)', network: 'Legacy CDMA' }
    ],
    IN: [
        { prefixes: ['98', '99', '97', '96', '95', '94', '93', '92', '91', '90'], carrier: 'Indian Mobile Carrier (Jio / Airtel / Vi / BSNL — MNP enabled)', network: '5G / 4G / LTE' },
        { prefixes: ['8', '7', '6'], carrier: 'Indian Mobile Carrier (Jio / Airtel / Vi / BSNL — MNP enabled)', network: '5G / 4G / LTE' }
    ],
    PK: [
        { prefixes: ['300', '301', '302', '303', '304', '305', '306', '307', '308', '309'], carrier: 'Jazz (Mobilink)', network: '4G / LTE' },
        { prefixes: ['310', '311', '312', '313', '314', '315', '316', '317', '318'], carrier: 'Zong (CMPak)', network: '4G / LTE' },
        { prefixes: ['320', '321', '322', '323', '324', '325'], carrier: 'Jazz / Warid', network: '4G / LTE' },
        { prefixes: ['330', '331', '332', '333', '334', '335', '336', '337'], carrier: 'Ufone (PTCL)', network: '4G / LTE' },
        { prefixes: ['340', '341', '342', '343', '344', '345', '346', '347'], carrier: 'Telenor Pakistan', network: '4G / LTE' },
        { prefixes: ['355'], carrier: 'SCOM (Special Communications Organization)', network: '4G / 3G' }
    ],
    GB: [
        { prefixes: ['71', '72', '73', '74', '75', '77', '78', '79'], carrier: 'UK Mobile Network (EE / O2 / Vodafone / Three — MNP enabled)', network: '5G / 4G / LTE' }
    ],
    AE: [
        { prefixes: ['50', '54', '56'], carrier: 'Etisalat (e& UAE)', network: '5G / 4G / LTE' },
        { prefixes: ['52', '55', '58'], carrier: 'du (Emirates Integrated Telecommunications)', network: '5G / 4G / LTE' }
    ],
    SA: [
        { prefixes: ['50', '53', '55'], carrier: 'STC (Saudi Telecom Company)', network: '5G / 4G / LTE' },
        { prefixes: ['54', '56'], carrier: 'Mobily (Etihad Etisalat)', network: '5G / 4G / LTE' },
        { prefixes: ['58', '59'], carrier: 'Zain Saudi Arabia', network: '5G / 4G / LTE' },
        { prefixes: ['570', '571', '572'], carrier: 'Virgin Mobile KSA', network: '4G / LTE' },
        { prefixes: ['576', '577', '578'], carrier: 'Lebara Mobile KSA', network: '4G / LTE' }
    ],
    MY: [
        { prefixes: ['10', '11', '14', '16'], carrier: 'DiGi / CelcomDigi (MNP enabled)', network: '5G / 4G / LTE' },
        { prefixes: ['12', '17'], carrier: 'Maxis (Hotlink)', network: '5G / 4G / LTE' },
        { prefixes: ['13', '19'], carrier: 'Celcom (CelcomDigi)', network: '5G / 4G / LTE' },
        { prefixes: ['18'], carrier: 'U Mobile', network: '5G / 4G / LTE' }
    ],
    SG: [
        { prefixes: ['8', '9'], carrier: 'Singapore Mobile (Singtel / StarHub / M1 / Simba)', network: '5G / 4G / LTE' }
    ],
    ID: [
        { prefixes: ['811', '812', '813', '821', '822', '823', '851', '852', '853'], carrier: 'Telkomsel', network: '5G / 4G / LTE' },
        { prefixes: ['814', '815', '816', '855', '856', '857', '858'], carrier: 'Indosat Ooredoo Hutchison (IM3)', network: '4G / LTE' },
        { prefixes: ['817', '818', '819', '859', '877', '878'], carrier: 'XL Axiata', network: '4G / LTE' },
        { prefixes: ['895', '896', '897', '898', '899'], carrier: 'Tri (3 Indonesia)', network: '4G / LTE' },
        { prefixes: ['881', '882', '883', '884', '885', '886', '887', '888', '889'], carrier: 'Smartfren', network: '4G / LTE' }
    ],
    TR: [
        { prefixes: ['53'], carrier: 'Turkcell', network: '4.5G / LTE' },
        { prefixes: ['54'], carrier: 'Vodafone Turkey', network: '4.5G / LTE' },
        { prefixes: ['50', '55'], carrier: 'Türk Telekom', network: '4.5G / LTE' }
    ],
    EG: [
        { prefixes: ['10'], carrier: 'Vodafone Egypt', network: '4G / LTE' },
        { prefixes: ['11'], carrier: 'Etisalat Misr (e& Egypt)', network: '4G / LTE' },
        { prefixes: ['12'], carrier: 'Orange Egypt', network: '4G / LTE' },
        { prefixes: ['15'], carrier: 'WE (Telecom Egypt)', network: '4G / LTE' }
    ],
    NG: [
        { prefixes: ['803', '806', '703', '706', '813', '816', '810', '814', '903', '906'], carrier: 'MTN Nigeria', network: '5G / 4G / LTE' },
        { prefixes: ['802', '808', '708', '812', '701', '902', '901', '907'], carrier: 'Airtel Nigeria', network: '4G / LTE' },
        { prefixes: ['805', '807', '705', '815', '811', '905'], carrier: 'Globacom (Glo)', network: '4G / LTE' },
        { prefixes: ['809', '818', '817', '909', '908'], carrier: '9mobile', network: '4G / LTE' }
    ]
};

const TYPE_LABELS = {
    MOBILE: 'Mobile',
    FIXED_LINE: 'Fixed Line (Landline)',
    FIXED_LINE_OR_MOBILE: 'Fixed Line or Mobile',
    TOLL_FREE: 'Toll-Free',
    PREMIUM_RATE: 'Premium Rate',
    SHARED_COST: 'Shared Cost',
    VOIP: 'VoIP',
    PERSONAL_NUMBER: 'Personal Number',
    PAGER: 'Pager',
    UAN: 'Universal Access Number (UAN)',
    VOICEMAIL: 'Voicemail'
};

function detectCarrier(countryCode, nationalNumber, numberType) {
    if (!countryCode || !nationalNumber) {
        return { carrier: 'Unknown', network: 'Unknown' };
    }
    if (numberType && numberType !== 'MOBILE' && numberType !== 'FIXED_LINE_OR_MOBILE') {
        return {
            carrier: `${TYPE_LABELS[numberType] || numberType} Line`,
            network: TYPE_LABELS[numberType] || 'Public Switched / Virtual Network'
        };
    }

    const rules = CARRIER_PREFIXES[countryCode];
    if (rules) {
        for (const rule of rules) {
            if (rule.prefixes.some(p => nationalNumber.startsWith(p))) {
                return { carrier: rule.carrier, network: rule.network };
            }
        }
    }

    if (countryCode === 'US' || countryCode === 'CA') {
        return {
            carrier: 'NANP Carrier (AT&T / Verizon / T-Mobile / Bell / Rogers — pooled & MNP enabled)',
            network: '5G / 4G LTE / PSTN'
        };
    }

    const countryObj = ct.getCountry(countryCode);
    return {
        carrier: countryObj ? `${countryObj.name} Telecom Operator` : 'Standard National Operator',
        network: numberType === 'VOIP' ? 'VoIP / Virtual' : 'Cellular / PSTN'
    };
}

function inspectPhoneNumber(rawInput, defaultCountry) {
    const cleaned = String(rawInput || '').trim();
    if (!cleaned) {
        return { success: false, message: 'Please enter a phone number.' };
    }

    // Strip decorative punctuation while keeping leading '+' and digits
    let normalized = cleaned.replace(/[\s\-().]/g, '');
    // Normalize international '00' dial prefix (e.g. 00880..., 0044..., 001...) to '+'
    if (normalized.startsWith('00') && normalized.length > 6) {
        normalized = '+' + normalized.slice(2);
    }

    // Auto-normalize local Bangladesh 01xxxxxxxxx input if no leading '+'
    if (!normalized.startsWith('+') && /^01[3-9]\d{8}$/.test(normalized) && (!defaultCountry || defaultCountry === 'AUTO' || defaultCountry === 'BD')) {
        defaultCountry = 'BD';
    }

    const regionHint = (defaultCountry && defaultCountry !== 'AUTO') ? defaultCountry.toUpperCase() : undefined;

    let phone = parsePhoneNumberFromString(normalized, regionHint);

    // If user entered digits with country code without '+', automatically parse as '+' + digits across all countries
    if ((!phone || !phone.isValid()) && !normalized.startsWith('+') && /^\d{7,15}$/.test(normalized)) {
        const withPlus = parsePhoneNumberFromString('+' + normalized);
        if (withPlus && withPlus.isValid()) {
            phone = withPlus;
        } else if (!phone && withPlus) {
            phone = withPlus;
        }
    }

    if (!phone) {
        return {
            success: true,
            valid: false,
            possible: false,
            input: cleaned,
            countryCode: 'N/A',
            countryName: 'Unknown Region',
            flag: '🌐',
            flagUrl: null,
            callingCode: 'N/A',
            lineType: 'Unknown',
            carrier: 'Unknown',
            network: 'Unknown',
            timezones: [],
            formats: {},
            reason: 'Number format could not be recognized. Please include a valid country code (e.g. +1415..., +447..., +88017...).'
        };
    }

    const valid = phone.isValid();
    const possible = phone.isPossible();
    const countryCode = phone.country || regionHint || '';
    const callingCode = phone.countryCallingCode ? `+${phone.countryCallingCode}` : '';
    const rawType = phone.getType();
    const typeLabel = rawType ? (TYPE_LABELS[rawType] || rawType) : (valid ? 'General / Mixed Line' : 'Unknown');

    const ctCountry = countryCode ? ct.getCountry(countryCode) : null;
    let countryName = ctCountry ? ctCountry.name : '';
    if (!countryName && countryCode && regionNames) {
        try { countryName = regionNames.of(countryCode) || countryCode; } catch (e) { countryName = countryCode; }
    }

    const timezones = (ctCountry && Array.isArray(ctCountry.timezones)) ? ctCountry.timezones : [];
    const carrierInfo = detectCarrier(countryCode, phone.nationalNumber, rawType);
    const flagUrl = countryCode && countryCode.length === 2
        ? `https://flagcdn.com/w80/${countryCode.toLowerCase()}.png`
        : null;

    return {
        success: true,
        valid,
        possible,
        input: cleaned,
        countryCode: countryCode || 'N/A',
        countryName: countryName || 'Unknown Region',
        flag: getFlagEmoji(countryCode),
        flagUrl,
        callingCode: callingCode || 'N/A',
        nationalNumber: phone.nationalNumber || '',
        formats: {
            e164: phone.number || normalized,
            international: phone.formatInternational(),
            national: phone.formatNational(),
            uri: phone.getURI()
        },
        lineType: typeLabel,
        lineTypeRaw: rawType || 'UNKNOWN',
        carrier: carrierInfo.carrier,
        network: carrierInfo.network,
        timezones,
        supportedRegionsCount: getCountries().length,
        reason: valid
            ? 'Valid number verified against ITU-T / libphonenumber metadata.'
            : (possible ? 'Length is possible, but prefix/pattern does not match an assigned active range.' : 'Invalid phone number length or country prefix.')
    };
}

module.exports = { inspectPhoneNumber };
