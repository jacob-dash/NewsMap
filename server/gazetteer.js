// Compact gazetteer: country centroids + major cities/hotspots. Used to (a) sanity-check Claude's coordinates,
// (b) place items in heuristic mode (no API key), (c) seed Nominatim lookups. Coordinates are approximate.
export const COUNTRIES = {
  AF: ['Afghanistan', 33.9, 67.7], AL: ['Albania', 41.2, 20.2], DZ: ['Algeria', 28.0, 1.7], AO: ['Angola', -11.2, 17.9], AR: ['Argentina', -38.4, -63.6],
  AM: ['Armenia', 40.1, 45.0], AU: ['Australia', -25.3, 133.8], AT: ['Austria', 47.5, 14.6], AZ: ['Azerbaijan', 40.1, 47.6], BH: ['Bahrain', 26.0, 50.6],
  BD: ['Bangladesh', 23.7, 90.4], BY: ['Belarus', 53.7, 27.9], BE: ['Belgium', 50.5, 4.5], BJ: ['Benin', 9.3, 2.3], BO: ['Bolivia', -16.3, -63.6],
  BA: ['Bosnia and Herzegovina', 43.9, 17.7], BW: ['Botswana', -22.3, 24.7], BR: ['Brazil', -14.2, -51.9], BG: ['Bulgaria', 42.7, 25.5], BF: ['Burkina Faso', 12.2, -1.6],
  MM: ['Myanmar', 19.8, 96.7], BI: ['Burundi', -3.4, 29.9], KH: ['Cambodia', 12.6, 105.0], CM: ['Cameroon', 7.4, 12.4], CA: ['Canada', 56.1, -106.3],
  CF: ['Central African Republic', 6.6, 20.9], TD: ['Chad', 15.5, 18.7], CL: ['Chile', -35.7, -71.5], CN: ['China', 35.9, 104.2], CO: ['Colombia', 4.6, -74.3],
  CD: ['DR Congo', -4.0, 21.8], CG: ['Republic of the Congo', -0.2, 15.8], CR: ['Costa Rica', 9.7, -83.8], HR: ['Croatia', 45.1, 15.2], CU: ['Cuba', 21.5, -77.8],
  CY: ['Cyprus', 35.1, 33.4], CZ: ['Czech Republic', 49.8, 15.5], DK: ['Denmark', 56.3, 9.5], DJ: ['Djibouti', 11.8, 42.6], DO: ['Dominican Republic', 18.7, -70.2],
  EC: ['Ecuador', -1.8, -78.2], EG: ['Egypt', 26.8, 30.8], SV: ['El Salvador', 13.8, -88.9], ER: ['Eritrea', 15.2, 39.8], EE: ['Estonia', 58.6, 25.0],
  ET: ['Ethiopia', 9.1, 40.5], FI: ['Finland', 61.9, 25.7], FR: ['France', 46.2, 2.2], GA: ['Gabon', -0.8, 11.6], GE: ['Georgia', 42.3, 43.4],
  DE: ['Germany', 51.2, 10.5], GH: ['Ghana', 7.9, -1.0], GR: ['Greece', 39.1, 21.8], GT: ['Guatemala', 15.8, -90.2], GN: ['Guinea', 9.9, -9.7],
  HT: ['Haiti', 19.0, -72.3], HN: ['Honduras', 15.2, -86.2], HK: ['Hong Kong', 22.3, 114.2], HU: ['Hungary', 47.2, 19.5], IS: ['Iceland', 64.96, -19.0],
  IN: ['India', 20.6, 79.0], ID: ['Indonesia', -0.8, 113.9], IR: ['Iran', 32.4, 53.7], IQ: ['Iraq', 33.2, 43.7], IE: ['Ireland', 53.4, -8.2],
  IL: ['Israel', 31.0, 34.9], IT: ['Italy', 41.9, 12.6], CI: ["Côte d'Ivoire", 7.5, -5.5], JM: ['Jamaica', 18.1, -77.3], JP: ['Japan', 36.2, 138.3],
  JO: ['Jordan', 30.6, 36.2], KZ: ['Kazakhstan', 48.0, 66.9], KE: ['Kenya', -0.02, 37.9], KP: ['North Korea', 40.3, 127.5], KR: ['South Korea', 35.9, 127.8],
  XK: ['Kosovo', 42.6, 20.9], KW: ['Kuwait', 29.3, 47.5], KG: ['Kyrgyzstan', 41.2, 74.8], LA: ['Laos', 19.9, 102.5], LV: ['Latvia', 56.9, 24.6],
  LB: ['Lebanon', 33.9, 35.9], LR: ['Liberia', 6.4, -9.4], LY: ['Libya', 26.3, 17.2], LT: ['Lithuania', 55.2, 23.9], LU: ['Luxembourg', 49.8, 6.1],
  MG: ['Madagascar', -18.8, 46.9], MW: ['Malawi', -13.3, 34.3], MY: ['Malaysia', 4.2, 101.9], ML: ['Mali', 17.6, -4.0], MR: ['Mauritania', 21.0, -10.9],
  MX: ['Mexico', 23.6, -102.6], MD: ['Moldova', 47.4, 28.4], MN: ['Mongolia', 46.9, 103.8], ME: ['Montenegro', 42.7, 19.4], MA: ['Morocco', 31.8, -7.1],
  MZ: ['Mozambique', -18.7, 35.5], NA: ['Namibia', -22.96, 18.5], NP: ['Nepal', 28.4, 84.1], NL: ['Netherlands', 52.1, 5.3], NZ: ['New Zealand', -40.9, 174.9],
  NI: ['Nicaragua', 12.9, -85.2], NE: ['Niger', 17.6, 8.1], NG: ['Nigeria', 9.1, 8.7], MK: ['North Macedonia', 41.6, 21.7], NO: ['Norway', 60.5, 8.5],
  OM: ['Oman', 21.5, 55.9], PK: ['Pakistan', 30.4, 69.3], PS: ['Palestine', 31.9, 35.2], PA: ['Panama', 8.5, -80.8], PG: ['Papua New Guinea', -6.3, 143.96],
  PY: ['Paraguay', -23.4, -58.4], PE: ['Peru', -9.2, -75.0], PH: ['Philippines', 12.9, 121.8], PL: ['Poland', 51.9, 19.1], PT: ['Portugal', 39.4, -8.2],
  QA: ['Qatar', 25.4, 51.2], RO: ['Romania', 45.9, 25.0], RU: ['Russia', 61.5, 105.3], RW: ['Rwanda', -1.9, 29.9], SA: ['Saudi Arabia', 23.9, 45.1],
  SN: ['Senegal', 14.5, -14.5], RS: ['Serbia', 44.0, 21.0], SL: ['Sierra Leone', 8.5, -11.8], SG: ['Singapore', 1.35, 103.8], SK: ['Slovakia', 48.7, 19.7],
  SI: ['Slovenia', 46.2, 15.0], SO: ['Somalia', 5.2, 46.2], ZA: ['South Africa', -30.6, 22.9], SS: ['South Sudan', 6.9, 31.3], ES: ['Spain', 40.5, -3.7],
  LK: ['Sri Lanka', 7.9, 80.8], SD: ['Sudan', 12.9, 30.2], SE: ['Sweden', 60.1, 18.6], CH: ['Switzerland', 46.8, 8.2], SY: ['Syria', 34.8, 39.0],
  TW: ['Taiwan', 23.7, 121.0], TJ: ['Tajikistan', 38.9, 71.3], TZ: ['Tanzania', -6.4, 34.9], TH: ['Thailand', 15.9, 101.0], TL: ['Timor-Leste', -8.9, 125.7],
  TG: ['Togo', 8.6, 0.8], TN: ['Tunisia', 33.9, 9.5], TR: ['Turkey', 38.96, 35.2], TM: ['Turkmenistan', 38.97, 59.6], UG: ['Uganda', 1.4, 32.3],
  UA: ['Ukraine', 48.4, 31.2], AE: ['United Arab Emirates', 23.4, 53.8], GB: ['United Kingdom', 55.4, -3.4], US: ['United States', 37.1, -95.7], UY: ['Uruguay', -32.5, -55.8],
  UZ: ['Uzbekistan', 41.4, 64.6], VE: ['Venezuela', 6.4, -66.6], VN: ['Vietnam', 14.1, 108.3], YE: ['Yemen', 15.6, 48.5], ZM: ['Zambia', -13.1, 27.8], ZW: ['Zimbabwe', -19.0, 29.2],
  VU: ['Vanuatu', -15.4, 166.9], FJ: ['Fiji', -17.7, 178.1], SB: ['Solomon Islands', -9.6, 160.2], TO: ['Tonga', -21.2, -175.2], GL: ['Greenland', 71.7, -42.6], BT: ['Bhutan', 27.5, 90.4],
  MV: ['Maldives', 3.2, 73.2], BN: ['Brunei', 4.5, 114.7], TT: ['Trinidad and Tobago', 10.7, -61.2], BS: ['Bahamas', 25.0, -77.4], PR: ['Puerto Rico', 18.2, -66.5],
  AD: ['Andorra', 42.5, 1.6], AG: ['Antigua and Barbuda', 17.1, -61.8], BB: ['Barbados', 13.2, -59.5], BZ: ['Belize', 17.2, -88.5], CV: ['Cabo Verde', 16.0, -24.0],
  KM: ['Comoros', -11.9, 43.9], DM: ['Dominica', 15.4, -61.4], GQ: ['Equatorial Guinea', 1.6, 10.3], SZ: ['Eswatini', -26.5, 31.5], GM: ['Gambia', 13.4, -15.4],
  GD: ['Grenada', 12.1, -61.7], GW: ['Guinea-Bissau', 12.0, -15.0], GY: ['Guyana', 4.9, -58.9], KI: ['Kiribati', 1.4, 173.0], LS: ['Lesotho', -29.6, 28.2],
  LI: ['Liechtenstein', 47.2, 9.6], MT: ['Malta', 35.9, 14.4], MH: ['Marshall Islands', 7.1, 171.2], MU: ['Mauritius', -20.3, 57.6], FM: ['Micronesia', 6.9, 158.2],
  MC: ['Monaco', 43.7, 7.4], NR: ['Nauru', -0.5, 166.9], PW: ['Palau', 7.5, 134.6], KN: ['Saint Kitts and Nevis', 17.3, -62.7], LC: ['Saint Lucia', 13.9, -61.0],
  VC: ['Saint Vincent and the Grenadines', 13.2, -61.2], WS: ['Samoa', -13.8, -172.1], SM: ['San Marino', 43.9, 12.5], ST: ['São Tomé and Príncipe', 0.2, 6.6], SC: ['Seychelles', -4.7, 55.5],
  SR: ['Suriname', 4.0, -56.0], TV: ['Tuvalu', -8.5, 179.2], VA: ['Vatican City', 41.9, 12.45], NC: ['New Caledonia', -21.3, 165.6], EH: ['Western Sahara', 24.2, -13.0],
};

export const CITIES = [
  ['Kyiv', 'UA', 50.45, 30.52], ['Kharkiv', 'UA', 49.99, 36.23], ['Odesa', 'UA', 46.48, 30.72], ['Dnipro', 'UA', 48.46, 35.05], ['Zaporizhzhia', 'UA', 47.84, 35.14],
  ['Lviv', 'UA', 49.84, 24.03], ['Donetsk', 'UA', 48.02, 37.80], ['Kherson', 'UA', 46.64, 32.61], ['Sumy', 'UA', 50.91, 34.80], ['Pokrovsk', 'UA', 48.28, 37.18],
  ['Kramatorsk', 'UA', 48.72, 37.56], ['Mykolaiv', 'UA', 46.98, 31.99], ['Crimea', 'UA', 45.3, 34.4], ['Sevastopol', 'UA', 44.6, 33.5],
  ['Moscow', 'RU', 55.76, 37.62], ['Saint Petersburg', 'RU', 59.93, 30.32], ['Belgorod', 'RU', 50.6, 36.6], ['Kursk', 'RU', 51.73, 36.19], ['Rostov', 'RU', 47.24, 39.70],
  ['Gaza', 'PS', 31.5, 34.47], ['Gaza City', 'PS', 31.5, 34.47], ['Rafah', 'PS', 31.29, 34.26], ['Khan Younis', 'PS', 31.34, 34.31], ['West Bank', 'PS', 31.95, 35.3],
  ['Ramallah', 'PS', 31.9, 35.2], ['Jenin', 'PS', 32.46, 35.3], ['Tel Aviv', 'IL', 32.08, 34.78], ['Jerusalem', 'IL', 31.77, 35.21], ['Haifa', 'IL', 32.79, 34.99],
  ['Beirut', 'LB', 33.89, 35.50], ['Damascus', 'SY', 33.51, 36.29], ['Aleppo', 'SY', 36.2, 37.16], ['Idlib', 'SY', 35.93, 36.63], ['Baghdad', 'IQ', 33.31, 44.37],
  ['Erbil', 'IQ', 36.19, 44.01], ['Mosul', 'IQ', 36.34, 43.13], ['Tehran', 'IR', 35.69, 51.39], ['Isfahan', 'IR', 32.65, 51.67], ['Sanaa', 'YE', 15.37, 44.19],
  ['Aden', 'YE', 12.79, 45.03], ['Hodeidah', 'YE', 14.8, 42.95], ['Riyadh', 'SA', 24.71, 46.68], ['Jeddah', 'SA', 21.49, 39.19], ['Dubai', 'AE', 25.2, 55.27],
  ['Abu Dhabi', 'AE', 24.45, 54.38], ['Doha', 'QA', 25.29, 51.53], ['Kuwait City', 'KW', 29.38, 47.99], ['Muscat', 'OM', 23.59, 58.41], ['Amman', 'JO', 31.95, 35.93],
  ['Cairo', 'EG', 30.04, 31.24], ['Khartoum', 'SD', 15.5, 32.56], ['El Fasher', 'SD', 13.63, 25.35], ['Port Sudan', 'SD', 19.6, 37.2], ['Tripoli', 'LY', 32.89, 13.19],
  ['Benghazi', 'LY', 32.12, 20.07], ['Tunis', 'TN', 36.8, 10.18], ['Algiers', 'DZ', 36.75, 3.06], ['Rabat', 'MA', 34.02, -6.84], ['Casablanca', 'MA', 33.57, -7.59],
  ['Mogadishu', 'SO', 2.05, 45.32], ['Addis Ababa', 'ET', 9.03, 38.74], ['Nairobi', 'KE', -1.29, 36.82], ['Kampala', 'UG', 0.35, 32.58], ['Kinshasa', 'CD', -4.32, 15.31],
  ['Goma', 'CD', -1.68, 29.22], ['Bukavu', 'CD', -2.5, 28.86], ['Kigali', 'RW', -1.94, 30.06], ['Lagos', 'NG', 6.52, 3.38], ['Abuja', 'NG', 9.06, 7.49],
  ['Kano', 'NG', 12.0, 8.52], ['Maiduguri', 'NG', 11.83, 13.15], ['Accra', 'GH', 5.6, -0.19], ['Dakar', 'SN', 14.72, -17.47], ['Bamako', 'ML', 12.64, -8.0],
  ['Ouagadougou', 'BF', 12.37, -1.52], ['Niamey', 'NE', 13.51, 2.11], ["N'Djamena", 'TD', 12.13, 15.06], ['Johannesburg', 'ZA', -26.2, 28.05], ['Cape Town', 'ZA', -33.93, 18.42],
  ['Pretoria', 'ZA', -25.75, 28.19], ['Maputo', 'MZ', -25.97, 32.57], ['Harare', 'ZW', -17.83, 31.05], ['Lusaka', 'ZM', -15.39, 28.32], ['Antananarivo', 'MG', -18.88, 47.51],
  ['Washington', 'US', 38.9, -77.04], ['Washington, D.C.', 'US', 38.9, -77.04], ['New York', 'US', 40.71, -74.01], ['Los Angeles', 'US', 34.05, -118.24], ['Chicago', 'US', 41.88, -87.63],
  ['Houston', 'US', 29.76, -95.37], ['Miami', 'US', 25.76, -80.19], ['San Francisco', 'US', 37.77, -122.42], ['Seattle', 'US', 47.61, -122.33], ['Boston', 'US', 42.36, -71.06],
  ['Atlanta', 'US', 33.75, -84.39], ['Dallas', 'US', 32.78, -96.8], ['Denver', 'US', 39.74, -104.99], ['Phoenix', 'US', 33.45, -112.07], ['Las Vegas', 'US', 36.17, -115.14],
  ['Minneapolis', 'US', 44.98, -93.27], ['Detroit', 'US', 42.33, -83.05], ['Philadelphia', 'US', 39.95, -75.17], ['New Orleans', 'US', 29.95, -90.07], ['Honolulu', 'US', 21.31, -157.86],
  ['Texas', 'US', 31.0, -100.0], ['California', 'US', 36.8, -119.4], ['Florida', 'US', 27.8, -81.7], ['Alaska', 'US', 64.2, -149.5], ['Pentagon', 'US', 38.87, -77.06],
  ['Ottawa', 'CA', 45.42, -75.7], ['Toronto', 'CA', 43.65, -79.38], ['Vancouver', 'CA', 49.28, -123.12], ['Montreal', 'CA', 45.5, -73.57],
  ['Mexico City', 'MX', 19.43, -99.13], ['Tijuana', 'MX', 32.51, -117.04], ['Culiacán', 'MX', 24.8, -107.39], ['Guatemala City', 'GT', 14.63, -90.51], ['Port-au-Prince', 'HT', 18.54, -72.34],
  ['Havana', 'CU', 23.11, -82.37], ['Caracas', 'VE', 10.48, -66.9], ['Bogotá', 'CO', 4.71, -74.07], ['Medellín', 'CO', 6.24, -75.58], ['Quito', 'EC', -0.18, -78.47],
  ['Guayaquil', 'EC', -2.17, -79.92], ['Lima', 'PE', -12.05, -77.04], ['La Paz', 'BO', -16.5, -68.15], ['Santiago', 'CL', -33.45, -70.67], ['Buenos Aires', 'AR', -34.6, -58.38],
  ['Brasília', 'BR', -15.79, -47.88], ['São Paulo', 'BR', -23.55, -46.63], ['Rio de Janeiro', 'BR', -22.91, -43.17], ['Montevideo', 'UY', -34.9, -56.16], ['Asunción', 'PY', -25.26, -57.58],
  ['London', 'GB', 51.51, -0.13], ['Manchester', 'GB', 53.48, -2.24], ['Birmingham', 'GB', 52.49, -1.89], ['Glasgow', 'GB', 55.86, -4.25], ['Belfast', 'GB', 54.6, -5.93],
  ['Dublin', 'IE', 53.35, -6.26], ['Paris', 'FR', 48.86, 2.35], ['Marseille', 'FR', 43.3, 5.37], ['Lyon', 'FR', 45.76, 4.84], ['Berlin', 'DE', 52.52, 13.41],
  ['Munich', 'DE', 48.14, 11.58], ['Frankfurt', 'DE', 50.11, 8.68], ['Hamburg', 'DE', 53.55, 9.99], ['Brussels', 'BE', 50.85, 4.35], ['Amsterdam', 'NL', 52.37, 4.9],
  ['The Hague', 'NL', 52.08, 4.31], ['Madrid', 'ES', 40.42, -3.7], ['Barcelona', 'ES', 41.39, 2.17], ['Valencia', 'ES', 39.47, -0.38], ['Lisbon', 'PT', 38.72, -9.14],
  ['Rome', 'IT', 41.9, 12.5], ['Milan', 'IT', 45.46, 9.19], ['Naples', 'IT', 40.85, 14.27], ['Vienna', 'AT', 48.21, 16.37], ['Zurich', 'CH', 47.38, 8.54],
  ['Geneva', 'CH', 46.2, 6.14], ['Bern', 'CH', 46.95, 7.45], ['Prague', 'CZ', 50.08, 14.44], ['Warsaw', 'PL', 52.23, 21.01], ['Kraków', 'PL', 50.06, 19.94],
  ['Budapest', 'HU', 47.5, 19.04], ['Bucharest', 'RO', 44.43, 26.1], ['Sofia', 'BG', 42.7, 23.32], ['Belgrade', 'RS', 44.79, 20.47], ['Sarajevo', 'BA', 43.86, 18.41],
  ['Zagreb', 'HR', 45.81, 15.98], ['Athens', 'GR', 37.98, 23.73], ['Istanbul', 'TR', 41.01, 28.98], ['Ankara', 'TR', 39.93, 32.86], ['Nicosia', 'CY', 35.17, 33.36],
  ['Chisinau', 'MD', 47.01, 28.86], ['Minsk', 'BY', 53.9, 27.57], ['Vilnius', 'LT', 54.69, 25.28], ['Riga', 'LV', 56.95, 24.11], ['Tallinn', 'EE', 59.44, 24.75],
  ['Helsinki', 'FI', 60.17, 24.94], ['Stockholm', 'SE', 59.33, 18.07], ['Oslo', 'NO', 59.91, 10.75], ['Copenhagen', 'DK', 55.68, 12.57], ['Reykjavik', 'IS', 64.15, -21.94],
  ['Tbilisi', 'GE', 41.72, 44.83], ['Yerevan', 'AM', 40.18, 44.51], ['Baku', 'AZ', 40.41, 49.87], ['Astana', 'KZ', 51.17, 71.43], ['Almaty', 'KZ', 43.24, 76.89],
  ['Tashkent', 'UZ', 41.3, 69.24], ['Bishkek', 'KG', 42.87, 74.59], ['Dushanbe', 'TJ', 38.56, 68.79], ['Kabul', 'AF', 34.53, 69.17], ['Kandahar', 'AF', 31.62, 65.72],
  ['Islamabad', 'PK', 33.69, 73.04], ['Karachi', 'PK', 24.86, 67.01], ['Lahore', 'PK', 31.55, 74.34], ['Peshawar', 'PK', 34.01, 71.58], ['Quetta', 'PK', 30.18, 66.98],
  ['New Delhi', 'IN', 28.61, 77.21], ['Delhi', 'IN', 28.61, 77.21], ['Mumbai', 'IN', 19.08, 72.88], ['Kolkata', 'IN', 22.57, 88.36], ['Chennai', 'IN', 13.08, 80.27],
  ['Bengaluru', 'IN', 12.97, 77.59], ['Hyderabad', 'IN', 17.39, 78.49], ['Srinagar', 'IN', 34.08, 74.8], ['Kashmir', 'IN', 34.0, 75.3], ['Manipur', 'IN', 24.8, 93.9],
  ['Dhaka', 'BD', 23.81, 90.41], ['Kathmandu', 'NP', 27.72, 85.32], ['Colombo', 'LK', 6.93, 79.85], ['Male', 'MV', 4.18, 73.51], ['Yangon', 'MM', 16.87, 96.2],
  ['Naypyidaw', 'MM', 19.76, 96.08], ['Bangkok', 'TH', 13.76, 100.5], ['Hanoi', 'VN', 21.03, 105.85], ['Ho Chi Minh City', 'VN', 10.82, 106.63], ['Phnom Penh', 'KH', 11.56, 104.92],
  ['Vientiane', 'LA', 17.97, 102.63], ['Kuala Lumpur', 'MY', 3.14, 101.69], ['Singapore', 'SG', 1.35, 103.82], ['Jakarta', 'ID', -6.21, 106.85], ['Bali', 'ID', -8.4, 115.2],
  ['Manila', 'PH', 14.6, 120.98], ['Mindanao', 'PH', 7.9, 125.0], ['Beijing', 'CN', 39.9, 116.4], ['Shanghai', 'CN', 31.23, 121.47], ['Guangzhou', 'CN', 23.13, 113.26],
  ['Shenzhen', 'CN', 22.54, 114.06], ['Hong Kong', 'HK', 22.32, 114.17], ['Macau', 'CN', 22.2, 113.55], ['Xinjiang', 'CN', 41.0, 85.0], ['Tibet', 'CN', 31.0, 88.0],
  ['Taipei', 'TW', 25.03, 121.57], ['Taiwan Strait', 'TW', 24.5, 119.5], ['Seoul', 'KR', 37.57, 126.98], ['Busan', 'KR', 35.18, 129.08], ['Pyongyang', 'KP', 39.02, 125.75],
  ['Tokyo', 'JP', 35.68, 139.69], ['Osaka', 'JP', 34.69, 135.5], ['Okinawa', 'JP', 26.5, 127.9], ['Fukushima', 'JP', 37.75, 140.47], ['Ulaanbaatar', 'MN', 47.92, 106.92],
  ['Sydney', 'AU', -33.87, 151.21], ['Melbourne', 'AU', -37.81, 144.96], ['Canberra', 'AU', -35.28, 149.13], ['Brisbane', 'AU', -27.47, 153.03], ['Perth', 'AU', -31.95, 115.86],
  ['Auckland', 'NZ', -36.85, 174.76], ['Wellington', 'NZ', -41.29, 174.78], ['Port Moresby', 'PG', -9.44, 147.18], ['Suva', 'FJ', -18.14, 178.44], ['Nuuk', 'GL', 64.18, -51.72],
  ['Red Sea', '', 20.0, 38.5], ['Black Sea', '', 43.4, 34.5], ['South China Sea', '', 12.0, 114.0], ['Strait of Hormuz', '', 26.6, 56.3], ['Persian Gulf', '', 26.5, 51.5],
  ['Mediterranean', '', 35.0, 18.0], ['Baltic Sea', '', 57.5, 19.5], ['Gulf of Aden', '', 12.5, 47.0], ['Panama Canal', 'PA', 9.1, -79.7], ['Suez Canal', 'EG', 30.5, 32.3],
  ['Brussels (EU)', 'BE', 50.85, 4.35], ['United Nations', 'US', 40.75, -73.97], ['Kremlin', 'RU', 55.75, 37.62], ['White House', 'US', 38.9, -77.04], ['Vatican', 'IT', 41.9, 12.45],
  ['Donbas', 'UA', 48.3, 38.0], ['Sahel', 'ML', 15.0, 0.0], ['Darfur', 'SD', 13.5, 25.0], ['Tigray', 'ET', 14.0, 38.5], ['Golan Heights', 'SY', 33.0, 35.8],
  ['Nagorno-Karabakh', 'AZ', 39.8, 46.8], ['Kaliningrad', 'RU', 54.7, 20.5], ['Svalbard', 'NO', 78.2, 15.6], ['Antarctica', '', -80, 0],
];

export const NAME_TO_CC = new Map();
for (const [cc, [name]] of Object.entries(COUNTRIES)) NAME_TO_CC.set(name.toLowerCase(), cc);
const ALIASES = { usa: 'US', 'u.s.': 'US', 'u.s': 'US', america: 'US', 'united states of america': 'US', uk: 'GB', britain: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', 'great britain': 'GB',
  'south korea': 'KR', 'north korea': 'KP', 'drc': 'CD', 'congo': 'CD', 'uae': 'AE', 'emirates': 'AE', burma: 'MM', 'czechia': 'CZ', 'holland': 'NL', 'palestinian': 'PS', 'israeli': 'IL', 'russian': 'RU', 'ukrainian': 'UA', 'iranian': 'IR', 'chinese': 'CN', 'taiwanese': 'TW', 'turkish': 'TR', 'türkiye': 'TR', 'turkiye': 'TR', 'syrian': 'SY', 'lebanese': 'LB', 'yemeni': 'YE', 'houthi': 'YE', 'houthis': 'YE', 'hezbollah': 'LB', 'hamas': 'PS', 'gazan': 'PS', 'sudanese': 'SD', 'french': 'FR', 'german': 'DE', 'british': 'GB', 'american': 'US', 'mexican': 'MX', 'indian': 'IN', 'pakistani': 'PK', 'japanese': 'JP', 'korean': 'KR', 'kurdish': 'IQ', 'libyan': 'LY', 'somali': 'SO', 'nigerian': 'NG', 'kenyan': 'KE', 'ethiopian': 'ET', 'congolese': 'CD', 'afghan': 'AF', 'taliban': 'AF', 'venezuelan': 'VE', 'cuban': 'CU', 'haitian': 'HT', 'brazilian': 'BR', 'argentine': 'AR', 'colombian': 'CO', 'polish': 'PL', 'greek': 'GR', 'italian': 'IT', 'spanish': 'ES', 'dutch': 'NL', 'belgian': 'BE', 'swedish': 'SE', 'norwegian': 'NO', 'danish': 'DK', 'finnish': 'FI', 'canadian': 'CA', 'australian': 'AU', 'philippine': 'PH', 'filipino': 'PH', 'indonesian': 'ID', 'thai': 'TH', 'vietnamese': 'VN', 'malaysian': 'MY', 'bangladeshi': 'BD', 'nepali': 'NP', 'egyptian': 'EG', 'saudi': 'SA', 'iraqi': 'IQ', 'jordanian': 'JO', 'moroccan': 'MA', 'algerian': 'DZ', 'tunisian': 'TN', 'nato': 'BE', 'eu': 'BE', 'european union': 'BE' };
for (const [k, v] of Object.entries(ALIASES)) NAME_TO_CC.set(k, v);

export function countryCode(name) {
  if (!name) return '';
  const n = String(name).trim();
  if (/^[A-Z]{2}$/.test(n) && COUNTRIES[n]) return n;
  return NAME_TO_CC.get(n.toLowerCase()) || '';
}
export function countryName(cc) { return COUNTRIES[cc]?.[0] || cc || ''; }
export function countryCentroid(cc) { const c = COUNTRIES[cc]; return c ? { lat: c[1], lon: c[2] } : null; }

// Find the most specific place mentioned in free text. Cities beat countries; longer names beat shorter.
export function findPlaceInText(text) {
  const t = ` ${String(text || '').toLowerCase()} `;
  let best = null;
  for (const [name, cc, lat, lon] of CITIES) {
    const n = name.toLowerCase();
    if (t.includes(` ${n} `) || t.includes(` ${n},`) || t.includes(` ${n}.`) || t.includes(` ${n}'`) || t.includes(` ${n}’`) || t.includes(` ${n}:`)) {
      if (!best || n.length > best.name.length) best = { name, country: cc, lat, lon, precision: 'city' };
    }
  }
  if (best) return best;
  for (const [key, cc] of NAME_TO_CC) {
    if (key.length < 3) continue;
    if (t.includes(` ${key} `) || t.includes(` ${key},`) || t.includes(` ${key}.`) || t.includes(` ${key}'`) || t.includes(` ${key}’`) || t.includes(` ${key}:`)) {
      const c = COUNTRIES[cc];
      if (!best || key.length > best.name.length) best = { name: c[0], country: cc, lat: c[1], lon: c[2], precision: 'country' };
    }
  }
  return best;
}

// Every country a text names, by its name, people or a big city: Set of codes. Names are matched as written with a
// capital ("male" is not Malé), and names that are as often something else are left out.
const AMBIGUOUS = new Set(['georgia', 'jordan', 'chad', 'niger', 'guinea', 'male', 'bali', 'texas', 'valencia', 'birmingham', 'manchester', 'hyderabad', 'nato', 'eu', 'european union']);
// US states count as the US; Georgia and Washington are left out (a country, a city that is listed anyway).
const STATES = 'Alabama,Alaska,Arizona,Arkansas,California,Colorado,Connecticut,Delaware,Florida,Hawaii,Idaho,Illinois,Indiana,Iowa,Kansas,Kentucky,Louisiana,Maine,Maryland,Massachusetts,Michigan,Minnesota,Mississippi,Missouri,Montana,Nebraska,Nevada,New Hampshire,New Jersey,New Mexico,New York,North Carolina,North Dakota,Ohio,Oklahoma,Oregon,Pennsylvania,Rhode Island,South Carolina,South Dakota,Tennessee,Texas,Utah,Vermont,Virginia,West Virginia,Wisconsin,Wyoming';
const NAMED = new Map(STATES.toLowerCase().split(',').map((name) => [name, 'US']));
for (const [k, cc] of NAME_TO_CC) if (!AMBIGUOUS.has(k)) NAMED.set(k, cc);
for (const [name, cc] of CITIES) if (cc && !AMBIGUOUS.has(name.toLowerCase())) NAMED.set(name.toLowerCase(), cc);
const NAMED_RE = new RegExp(`(?<![\\p{L}\\p{N}])(${[...NAMED.keys()].sort((a, b) => b.length - a.length).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}])`, 'giu');
export function countriesIn(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(NAMED_RE)) if (m[1][0] !== m[1][0].toLowerCase()) out.add(NAMED.get(m[1].toLowerCase()));
  if (/\bUS\b/.test(text)) out.add('US'); // not "us"
  return out;
}

// Seats of government. A story placed only at country level ("Russia says it downed 850 drones") is pinned here, not at
// the geographic middle: the middle of Russia is empty Siberia, of Canada the tundra, of Australia the outback. The
// centroid above is still what coordinates are sanity-checked against (Vladivostok is far from Moscow but fine).
export const CAPITALS = {
  AF: [34.53, 69.17], AL: [41.33, 19.82], DZ: [36.75, 3.06], AO: [-8.84, 13.23], AR: [-34.6, -58.38], AM: [40.18, 44.51], AU: [-35.28, 149.13],
  AT: [48.21, 16.37], AZ: [40.41, 49.87], BH: [26.23, 50.59], BD: [23.81, 90.41], BY: [53.9, 27.56], BE: [50.85, 4.35], BJ: [6.37, 2.39],
  BO: [-16.5, -68.15], BA: [43.86, 18.41], BW: [-24.65, 25.91], BR: [-15.79, -47.88], BG: [42.7, 23.32], BF: [12.37, -1.52], MM: [19.76, 96.08],
  BI: [-3.43, 29.93], KH: [11.56, 104.92], CM: [3.85, 11.5], CA: [45.42, -75.7], CF: [4.39, 18.56], TD: [12.13, 15.06], CL: [-33.45, -70.67],
  CN: [39.9, 116.4], CO: [4.71, -74.07], CD: [-4.32, 15.31], CG: [-4.27, 15.28], CR: [9.93, -84.08], HR: [45.81, 15.98], CU: [23.11, -82.37],
  CY: [35.17, 33.36], CZ: [50.08, 14.44], DK: [55.68, 12.57], DJ: [11.59, 43.15], DO: [18.49, -69.93], EC: [-0.18, -78.47], EG: [30.04, 31.24],
  SV: [13.69, -89.22], ER: [15.32, 38.93], EE: [59.44, 24.75], ET: [9.03, 38.74], FI: [60.17, 24.94], FR: [48.86, 2.35], GA: [0.42, 9.47],
  GE: [41.72, 44.78], DE: [52.52, 13.4], GH: [5.6, -0.19], GR: [37.98, 23.73], GT: [14.63, -90.51], GN: [9.64, -13.58], HT: [18.54, -72.34],
  HN: [14.07, -87.19], HK: [22.28, 114.16], HU: [47.5, 19.04], IS: [64.15, -21.94], IN: [28.61, 77.21], ID: [-6.21, 106.85], IR: [35.69, 51.39],
  IQ: [33.31, 44.37], IE: [53.35, -6.26], IL: [31.78, 35.22], IT: [41.9, 12.5], CI: [5.36, -4.01], JM: [18.0, -76.79], JP: [35.68, 139.69],
  JO: [31.95, 35.93], KZ: [51.17, 71.45], KE: [-1.29, 36.82], KP: [39.04, 125.76], KR: [37.57, 126.98], XK: [42.66, 21.17], KW: [29.38, 47.98],
  KG: [42.87, 74.59], LA: [17.98, 102.63], LV: [56.95, 24.11], LB: [33.89, 35.5], LR: [6.3, -10.8], LY: [32.89, 13.19], LT: [54.69, 25.28],
  LU: [49.61, 6.13], MG: [-18.88, 47.51], MW: [-13.96, 33.79], MY: [3.14, 101.69], ML: [12.64, -8.0], MR: [18.09, -15.98], MX: [19.43, -99.13],
  MD: [47.01, 28.86], MN: [47.89, 106.91], ME: [42.43, 19.26], MA: [34.02, -6.83], MZ: [-25.97, 32.57], NA: [-22.56, 17.08], NP: [27.72, 85.32],
  NL: [52.37, 4.9], NZ: [-41.29, 174.78], NI: [12.11, -86.24], NE: [13.51, 2.11], NG: [9.08, 7.4], MK: [42.0, 21.43], NO: [59.91, 10.75],
  OM: [23.59, 58.41], PK: [33.69, 73.06], PS: [31.9, 35.2], PA: [8.98, -79.52], PG: [-9.44, 147.18], PY: [-25.26, -57.58], PE: [-12.05, -77.04],
  PH: [14.6, 120.98], PL: [52.23, 21.01], PT: [38.72, -9.14], QA: [25.29, 51.53], RO: [44.43, 26.1], RU: [55.76, 37.62], RW: [-1.95, 30.06],
  SA: [24.71, 46.68], SN: [14.72, -17.47], RS: [44.79, 20.45], SL: [8.48, -13.23], SG: [1.29, 103.85], SK: [48.15, 17.11], SI: [46.06, 14.51],
  SO: [2.05, 45.32], ZA: [-25.75, 28.19], SS: [4.86, 31.57], ES: [40.42, -3.7], LK: [6.93, 79.86], SD: [15.5, 32.56], SE: [59.33, 18.07],
  CH: [46.95, 7.45], SY: [33.51, 36.29], TW: [25.03, 121.57], TJ: [38.56, 68.79], TZ: [-6.16, 35.75], TH: [13.76, 100.5], TL: [-8.56, 125.57],
  TG: [6.13, 1.22], TN: [36.81, 10.18], TR: [39.93, 32.86], TM: [37.96, 58.33], UG: [0.35, 32.58], UA: [50.45, 30.52], AE: [24.45, 54.38],
  GB: [51.51, -0.13], US: [38.9, -77.04], UY: [-34.9, -56.16], UZ: [41.3, 69.24], VE: [10.48, -66.9], VN: [21.03, 105.85], YE: [15.37, 44.19],
  ZM: [-15.39, 28.32], ZW: [-17.83, 31.05], VU: [-17.73, 168.32], FJ: [-18.14, 178.44], SB: [-9.43, 159.95], TO: [-21.14, -175.2], GL: [64.18, -51.72],
  BT: [27.47, 89.64], MV: [4.18, 73.51], BN: [4.9, 114.94], TT: [10.66, -61.51], BS: [25.05, -77.35], PR: [18.47, -66.11], AD: [42.51, 1.52],
  AG: [17.12, -61.85], BB: [13.1, -59.61], BZ: [17.25, -88.77], CV: [14.93, -23.51], KM: [-11.7, 43.26], DM: [15.3, -61.39], GQ: [3.75, 8.78],
  SZ: [-26.31, 31.14], GM: [13.45, -16.58], GD: [12.05, -61.75], GW: [11.86, -15.6], GY: [6.8, -58.16], KI: [1.33, 172.98], LS: [-29.31, 27.48],
  LI: [47.14, 9.52], MT: [35.9, 14.51], MH: [7.09, 171.38], MU: [-20.16, 57.5], FM: [6.92, 158.16], MC: [43.74, 7.42], NR: [-0.55, 166.92],
  PW: [7.5, 134.62], KN: [17.3, -62.72], LC: [14.01, -60.99], VC: [13.16, -61.22], WS: [-13.83, -171.76], SM: [43.94, 12.45], ST: [0.34, 6.73],
  SC: [-4.62, 55.45], SR: [5.85, -55.2], TV: [-8.52, 179.2], VA: [41.9, 12.45], NC: [-22.28, 166.46], EH: [27.15, -13.2],
};
export function countryAnchor(cc) { const c = CAPITALS[String(cc || '').toUpperCase()]; return c ? { lat: c[0], lon: c[1] } : countryCentroid(cc); }
