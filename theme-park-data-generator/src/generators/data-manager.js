const { format, addMinutes, subDays, startOfDay, differenceInMinutes } = require('date-fns');
const clock = require('../lib/clock');

const rng = require('../lib/random');
const { faker } = rng;
const {
  PARK_NAME,
  PARK_AREAS,
  DESTINATION_AREAS,
  ATTRACTIONS,
  RESTAURANTS,
  SHOPS,
  ATTRACTION_NAMES,
  RESTAURANT_NAMES,
} = require('../domain/constants');


class ThemeParkDataGenerator {
  constructor() {
    this.users = [];
    this.currentDate = clock.now();

    // Vocabulary comes from src/domain/constants.js — the single source of truth.
    // The original kept a second, conflicting copy here (6 areas, 12 attraction
    // names) that only generateSocialPosts() used, so posts referenced places
    // like "Thunder Mountain Railway" in "Future World" that appeared in no
    // movement, purchase or area rollup anywhere in the dataset.
    this.attractions = ATTRACTION_NAMES;
    this.areas = DESTINATION_AREAS;
  }

  generateUser(id) {
    const personalInfo = this.generatePersonalInfo();
    const user = {
      id: faker.string.uuid(),
      userId: `USER_${String(id).padStart(5, '0')}`,
      personalInfo: personalInfo,
      socialNetworks: this.generateSocialNetworks(personalInfo),
      visitorProfile: this.generateVisitorProfile(),
      currentVisit: null,
      visitHistory: [],
      loyaltyData: this.generateLoyaltyData(),
      lastActivity: clock.now(),
      isActive: false
    };

    const numPastVisits = this.getVisitCount(user.visitorProfile.type);
    for (let i = 0; i < numPastVisits; i++) {
      const daysAgo = faker.number.int({ min: 7, max: 365 });
      const visitDate = subDays(this.currentDate, daysAgo);
      user.visitHistory.push(this.generateParkVisit(user, visitDate));
    }

    user.socialPosts = this.generateSocialPosts(user);

    return user;
  }

  generateDiverseFirstName() {
    const diverseFirstNames = [
      'James', 'Mary', 'John', 'Patricia', 'Robert', 'Jennifer', 'Michael', 'Linda', 'William', 'Elizabeth',
      'David', 'Barbara', 'Richard', 'Susan', 'Joseph', 'Jessica', 'Thomas', 'Sarah', 'Christopher', 'Karen',
      'Charles', 'Nancy', 'Daniel', 'Lisa', 'Matthew', 'Betty', 'Anthony', 'Helen', 'Mark', 'Sandra',
      
      'Jose', 'Maria', 'Antonio', 'Carmen', 'Juan', 'Ana', 'Francisco', 'Rosa', 'Manuel', 'Teresa',
      'Carlos', 'Esperanza', 'Luis', 'Guadalupe', 'Miguel', 'Dolores', 'Rafael', 'Juanita', 'Fernando', 'Magdalena',
      'Diego', 'Luz', 'Ricardo', 'Francisca', 'Eduardo', 'Cristina', 'Pablo', 'Mercedes', 'Alejandro', 'Yolanda',
      
      'Darnell', 'Tanisha', 'Malik', 'Keisha', 'Jamal', 'Aisha', 'Tyrone', 'Latoya', 'Andre', 'Shaniqua',
      'Marcus', 'Jasmine', 'Terrell', 'Ebony', 'Deion', 'Tiffany', 'Jerome', 'Destiny', 'Lamont', 'Kiara',
      'Xavier', 'Imani', 'Quinton', 'Aaliyah', 'Devon', 'Zuri', 'Kendrick', 'Maya', 'Jalen', 'Nia',
      
      'Wei', 'Li', 'Hiroshi', 'Yuki', 'Raj', 'Priya', 'Chen', 'Mei', 'Akira', 'Sakura',
      'Arjun', 'Anjali', 'Zhang', 'Xin', 'Takeshi', 'Emiko', 'Amit', 'Kavya', 'Liu', 'Jing',
      'Ravi', 'Deepika', 'Park', 'Min-jun', 'Kenji', 'Haruka', 'Vikram', 'Shreya', 'Kumar', 'Divya',
      
      'Omar', 'Fatima', 'Ahmed', 'Aisha', 'Hassan', 'Nadia', 'Mohammad', 'Layla', 'Ali', 'Zahra',
      'Ibrahim', 'Yasmin', 'Mahmoud', 'Amira', 'Khalil', 'Rania', 'Tariq', 'Leila', 'Samir', 'Soraya',
      
      'Aiyana', 'Koda', 'Takoda', 'Aiyana', 'Chenoa', 'Akecheta', 'Onawa', 'Chayton', 'Aponi', 'Enapay',
      
      'Alessandro', 'Francesca', 'Klaus', 'Ingrid', 'Jean-Claude', 'Amelie', 'Dmitri', 'Natasha', 'Nikos', 'Sophia',
      'Lars', 'Astrid', 'Giovanni', 'Isabella', 'Pierre', 'Camille', 'Mikhail', 'Oksana', 'Andreas', 'Elena',
      
      'Aiden', 'Zoe', 'Ethan', 'Chloe', 'Noah', 'Grace', 'Liam', 'Ella', 'Mason', 'Aria',
      'Logan', 'Avery', 'Lucas', 'Riley', 'Jackson', 'Harper', 'Carter', 'Madison', 'Hunter', 'Lily'
    ];
    
    return faker.helpers.arrayElement(diverseFirstNames);
  }

  generateDiverseLastName() {
    const diverseLastNames = [
      'Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez',
      'Anderson', 'Taylor', 'Thomas', 'Hernandez', 'Moore', 'Martin', 'Jackson', 'Thompson', 'White', 'Lopez',
      'Lee', 'Gonzalez', 'Harris', 'Clark', 'Lewis', 'Robinson', 'Walker', 'Perez', 'Hall', 'Young',
      
      'Fernandez', 'Ramirez', 'Flores', 'Rivera', 'Gomez', 'Diaz', 'Reyes', 'Morales', 'Cruz', 'Ortiz',
      'Gutierrez', 'Vargas', 'Mendoza', 'Castillo', 'Jimenez', 'Romero', 'Herrera', 'Medina', 'Ruiz', 'Alvarez',
      'Moreno', 'Ramos', 'Castro', 'Torres', 'Sandoval', 'Vazquez', 'Aguirre', 'Delgado', 'Contreras', 'Espinoza',
      
      'Washington', 'Jefferson', 'Jackson', 'Franklin', 'Holmes', 'Banks', 'Coleman', 'Bryant', 'Powell', 'Ross',
      'Bell', 'Howard', 'Ward', 'Brooks', 'Watson', 'Reed', 'Cooper', 'Richardson', 'Henderson', 'Bailey',
      'Peterson', 'Roberts', 'Stewart', 'Sanders', 'Perry', 'Barnes', 'Jenkins', 'Parker', 'Morris', 'Rogers',
      
      'Wang', 'Li', 'Zhang', 'Liu', 'Chen', 'Yang', 'Huang', 'Zhao', 'Wu', 'Zhou',
      'Xu', 'Sun', 'Ma', 'Zhu', 'Hu', 'Guo', 'He', 'Lin', 'Luo', 'Gao',
      'Tanaka', 'Suzuki', 'Takahashi', 'Watanabe', 'Ito', 'Yamamoto', 'Nakamura', 'Kobayashi', 'Saito', 'Kato',
      'Kim', 'Park', 'Lee', 'Choi', 'Jung', 'Kang', 'Cho', 'Yoon', 'Jang', 'Lim',
      'Patel', 'Singh', 'Kumar', 'Sharma', 'Gupta', 'Agarwal', 'Jain', 'Bansal', 'Arora', 'Mehta',
      
      'Al-Ahmad', 'Al-Hassan', 'Al-Rahman', 'Khalil', 'Mansour', 'Farah', 'Nasser', 'Saleh', 'Khoury', 'Haddad',
      'Bishara', 'Toma', 'Awad', 'Zaydan', 'Qasemi', 'Rashid', 'Hakim', 'Amin', 'Zahra', 'Fares',
      
      'Mueller', 'Schmidt', 'Schneider', 'Fischer', 'Weber', 'Meyer', 'Wagner', 'Becker', 'Schulz', 'Hoffmann',
      'Rossi', 'Russo', 'Ferrari', 'Esposito', 'Bianchi', 'Romano', 'Colombo', 'Ricci', 'Marino', 'Greco',
      'Dubois', 'Martin', 'Bernard', 'Moreau', 'Laurent', 'Simon', 'Michel', 'Lefebvre', 'Leroy', 'Roux',
      'Petrov', 'Ivanov', 'Smirnov', 'Kuznetsov', 'Popov', 'Sokolov', 'Lebedev', 'Kozlov', 'Novikov', 'Morozov',
      
      'OConnor', 'OSullivan', 'OMalley', 'OBrien', 'McCarthy', 'Murphy', 'Kelly', 'Ryan', 'Gallagher', 'Doyle',
      'MacDonald', 'MacLeod', 'Campbell', 'Stewart', 'Thomson', 'Robertson', 'Anderson', 'MacDougall', 'Ferguson', 'Graham',
      
      'Andersen', 'Nielsen', 'Hansen', 'Pedersen', 'Larsen', 'Sorensen', 'Rasmussen', 'Jorgensen', 'Petersen', 'Madsen',
      'Lindberg', 'Lindqvist', 'Andersson', 'Johansson', 'Karlsson', 'Nilsson', 'Eriksson', 'Larsson', 'Olsson', 'Persson',
      
      'Begay', 'Yazzie', 'Benally', 'Tsosie', 'Joe', 'Nez', 'Antonio', 'Chee', 'Begaye', 'Platero',
      'Crow Feather', 'Running Bear', 'Eagle Heart', 'Red Cloud', 'Standing Bear', 'White Horse', 'Black Elk', 'Lone Wolf'
    ];
    
    return faker.helpers.arrayElement(diverseLastNames);
  }

  generatePersonalInfo() {
    const firstName = this.generateDiverseFirstName();
    const lastName = this.generateDiverseLastName();
    const dob = faker.date.birthdate({ min: 21, max: 85, mode: 'age', refDate: clock.now() });
    
    const today = clock.now();
    let age = today.getFullYear() - dob.getFullYear();
    const monthDiff = today.getMonth() - dob.getMonth();
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < dob.getDate())) {
      age--;
    }
    
    const parkOpenDate = new Date('1977-10-04');
    const turned21Date = new Date(dob);
    turned21Date.setFullYear(turned21Date.getFullYear() + 21);
    
    const earliestMemberDate = new Date(Math.max(parkOpenDate.getTime(), turned21Date.getTime()));
    
    let memberSince = null;
    if (age >= 21 && earliestMemberDate <= today) {
      memberSince = faker.date.between({ 
        from: earliestMemberDate, 
        to: today 
      });
    }
    
    return {
      firstName,
      lastName,
      fullName: `${firstName} ${lastName}`,
      email: faker.internet.email({ firstName, lastName }).toLowerCase(),
      phone: faker.phone.number(),
      dateOfBirth: format(dob, 'yyyy-MM-dd'),
      age: age,
      memberSince: memberSince ? format(memberSince, 'yyyy-MM-dd') : null,
      address: {
        street: faker.location.streetAddress(),
        city: faker.location.city(),
        state: faker.location.state({ abbreviated: true }),
        zipCode: faker.location.zipCode(),
        country: 'USA'
      },
      preferences: {
        language: faker.helpers.arrayElement(['English', 'Spanish', 'French', 'German', 'Mandarin']),
        dietaryRestrictions: faker.helpers.arrayElements([
          'None', 'Vegetarian', 'Vegan', 'Gluten-Free', 'Nut Allergy', 'Dairy-Free', 'Halal', 'Kosher'
        ], { min: 0, max: 2 }),
        accessibilityNeeds: faker.helpers.arrayElements([
          'None', 'Wheelchair', 'Visual Impairment', 'Hearing Impairment', 'Mobility Assistance'
        ], { min: 0, max: 2 })
      }
    };
  }

  generateSocialNetworks(personalInfo) {
    const SOCIAL_NETWORKS = ['Facebook', 'Instagram', 'Twitter', 'TikTok', 'Snapchat', 'Pinterest', 'Reddit'];
    const numNetworks = faker.number.int({ min: 1, max: 5 });
    const selectedNetworks = faker.helpers.arrayElements(SOCIAL_NETWORKS, numNetworks);
    
    return selectedNetworks.map(network => ({
      platform: network,
      username: this.generateThemeParkUsername(personalInfo.firstName, personalInfo.lastName),
      followers: this.getFollowerCount(network),
      engagementRate: faker.number.float({ min: 0.5, max: 15, multipleOf: 0.1 }),
      verified: faker.datatype.boolean(0.05),
      lastActive: faker.date.recent({ days: 7, refDate: clock.now() })
    }));
  }

  generateThemeParkUsername(firstName, lastName) {
    const safeSuffixes = [
      'Fan', 'Lover', 'Explorer', 'Adventurer', 'Magic', 'Dreams', 'Thrills',
      'Rides', 'Fun', 'Joy', 'Wonder', 'Quest', 'Journey', 'Experience'
    ];
    const themeParkWords = [
      'Coaster', 'Magic', 'Castle', 'Adventure', 'Fantasy', 'Thrill', 'Ride',
      'Park', 'Quest', 'Journey', 'Wonder', 'Dreams', 'Fun', 'Joy'
    ];
    
    const safeNumbers = () => {
      const year = faker.number.int({ min: 1990, max: 2024 });
      const simple = faker.number.int({ min: 1, max: 99 });
      const avoidNumbers = [69, 420, 666];
      
      if (avoidNumbers.includes(simple)) {
        return faker.number.int({ min: 100, max: 999 });
      }
      return faker.helpers.arrayElement([year, simple, '']);
    };
    
    const usernameStyles = [
      () => `${firstName}${faker.helpers.arrayElement(themeParkWords)}${safeNumbers()}`,
      () => `${lastName}${faker.helpers.arrayElement(safeSuffixes)}${safeNumbers()}`,
      () => `${faker.helpers.arrayElement(themeParkWords)}${firstName}${safeNumbers()}`,
      () => `${firstName}${lastName}${faker.helpers.arrayElement(safeSuffixes)}`,
      () => `${firstName.charAt(0)}${lastName}${faker.helpers.arrayElement(themeParkWords)}${safeNumbers()}`
    ];
    
    return faker.helpers.arrayElement(usernameStyles)();
  }

  generateVisitorProfile() {
    const GROUP_TYPES = ['solo', 'couple', 'family_young_kids', 'family_teens', 'friends', 'school_group'];
    
    const type = faker.helpers.weightedArrayElement([
      { value: 'first_timer', weight: 25 },
      { value: 'occasional', weight: 40 },
      { value: 'regular', weight: 20 },
      { value: 'annual_pass', weight: 12 },
      { value: 'vip', weight: 3 }
    ]);

    const ATTRACTIONS = this.getAttractions();

    return {
      type,
      groupType: faker.helpers.arrayElement(GROUP_TYPES),
      groupSize: faker.number.int({ min: 1, max: 8 }),
      spendingTier: faker.helpers.weightedArrayElement([
        { value: 'budget', weight: 30 },
        { value: 'moderate', weight: 50 },
        { value: 'premium', weight: 20 }
      ]),
      favoriteAttractions: faker.helpers.arrayElements(ATTRACTIONS, { min: 2, max: 5 }).map(a => a.name),
      interests: faker.helpers.arrayElements([
        'Thrill Rides', 'Family Attractions', 'Character Meets', 'Shows', 
        'Dining', 'Shopping', 'Photography', 'Parades', 'Fireworks'
      ], { min: 2, max: 4 })
    };
  }

  generateLoyaltyData() {
    const hasAnnualPass = faker.datatype.boolean(0.15);
    
    return {
      memberId: hasAnnualPass ? `AP${faker.string.numeric(8)}` : null,
      membershipTier: hasAnnualPass ? 
        faker.helpers.arrayElement(['Silver', 'Gold', 'Platinum', 'Diamond']) : null,
      points: hasAnnualPass ? faker.number.int({ min: 100, max: 50000 }) : 0,
      lifetimeValue: faker.number.float({ min: 200, max: 25000, multipleOf: 0.01 }),
      referralCode: faker.string.alphanumeric(8).toUpperCase(),
      referredBy: faker.datatype.boolean(0.2) ? 
        `USER_${String(faker.number.int({ min: 1, max: 2000 })).padStart(5, '0')}` : null,
      emailOptIn: faker.datatype.boolean(0.6),
      pushNotifications: faker.datatype.boolean(0.4),
      appInstalled: faker.datatype.boolean(0.5)
    };
  }

  generateParkVisit(user, date = clock.now()) {
    const weather = this.generateWeatherData(date);
    const entryTime = this.generateEntryTime(date, weather);
    const stayDuration = this.getWeatherAdjustedStayDuration(weather);
    const exitTime = addMinutes(entryTime, stayDuration);
    
    const visit = {
      visitId: faker.string.uuid(),
      date: format(date, 'yyyy-MM-dd'),
      entryTime: entryTime && !isNaN(entryTime) ? format(entryTime, 'HH:mm:ss') : '09:00:00',
      exitTime: exitTime && !isNaN(exitTime) ? format(exitTime, 'HH:mm:ss') : '17:00:00',
      duration: stayDuration,
      entryGate: faker.helpers.arrayElement(['Main Gate', 'Resort Gate', 'VIP Entrance']),
      ticketType: this.getTicketType(user.visitorProfile.type),
      weather: weather,
      movements: [],
      purchases: [],
      interactions: [],
      isActive: false
    };

    if (date < clock.now()) {
      visit.movements = this.generateMovements(entryTime, exitTime, user, weather);
      visit.purchases = this.generatePurchases(visit.movements, user, weather);
      visit.interactions = this.generateInteractions(visit.movements);
      visit.metrics = this.calculateVisitMetrics(visit);
    }

    return visit;
  }

  generateWeatherData(date) {
    const month = date.getMonth();
    const arkansasWeatherPatterns = this.getArkansasWeatherPatterns(month);
    
    const condition = faker.helpers.weightedArrayElement(arkansasWeatherPatterns.conditions);
    const temperature = faker.number.int(arkansasWeatherPatterns.tempRange);
    const humidity = faker.number.int({ min: 40, max: 85 });
    const windSpeed = faker.number.int({ min: 2, max: 20 });
    
    return {
      condition: condition,
      temperature: temperature,
      humidity: humidity,
      windSpeed: windSpeed,
      visibility: condition === 'rain' || condition === 'thunderstorm' ? 
        faker.number.float({ min: 2, max: 8, multipleOf: 0.1 }) : 10,
      uvIndex: condition === 'sunny' ? faker.number.int({ min: 6, max: 10 }) :
               condition === 'cloudy' ? faker.number.int({ min: 3, max: 6 }) : 
               faker.number.int({ min: 1, max: 3 }),
      sunrise: `06:${faker.number.int({ min: 30, max: 45 })}`,
      sunset: `18:${faker.number.int({ min: 45, max: 59 })}`,
      hourlyForecast: this.generateHourlyForecast(date, condition, temperature),
      lastUpdated: clock.now()
    };
  }

  generateSingleMovement(user, currentArea, weather, currentTime) {
    const ATTRACTIONS = this.getAttractions();
    const RESTAURANTS = this.getRestaurants();
    const SHOPS = this.getShops();
    const PARK_AREAS = this.getParkAreas();

    let activityType;
    if (currentArea === 'Entrance Gates') {
      activityType = faker.helpers.weightedArrayElement([
        { value: 'walk', weight: 70 },  // High chance to walk from entrance
        { value: 'attraction', weight: 20 },
        { value: 'rest', weight: 10 }
      ]);
    } else if (currentArea === 'Main Street Plaza') {
      activityType = faker.helpers.weightedArrayElement([
        { value: 'walk', weight: 75 },     // Much higher chance to walk to other areas
        { value: 'attraction', weight: 15 },
        { value: 'restaurant', weight: 5 },
        { value: 'shop', weight: 3 },
        { value: 'rest', weight: 2 }
      ]);
    } else {
      activityType = faker.helpers.weightedArrayElement([
        { value: 'attraction', weight: 40 },
        { value: 'restaurant', weight: 20 },
        { value: 'shop', weight: 15 },
        { value: 'rest', weight: 10 },
        { value: 'walk', weight: 15 }
      ]);
    }

    const movement = {
      id: faker.string.uuid(),
      timestamp: currentTime.toISOString(),
      area: currentArea,
      activity: null,
      duration: 0,
      waitTime: 0
    };

    switch (activityType) {
      case 'attraction':
        let availableAttractions;
        if (currentArea === 'Entrance Gates') {
          availableAttractions = ATTRACTIONS.filter(a => a.area === 'Main Street Plaza' || a.area === 'Fantasy Kingdom');
        } else {
          availableAttractions = ATTRACTIONS.filter(a => a.area === currentArea);
          if (availableAttractions.length === 0 || faker.datatype.boolean(0.7)) {
            availableAttractions = ATTRACTIONS;
          }
        }
        
        if (weather && (weather.condition === 'rain' || weather.condition === 'thunderstorm' || weather.condition === 'snow')) {
          const indoorAttractions = availableAttractions.filter(a => !a.outdoor);
          if (indoorAttractions.length > 0 && faker.datatype.boolean(0.8)) {
            availableAttractions = indoorAttractions;
          }
        } else if (weather && weather.condition === 'hot' && weather.temperature > 90) {
          const coolAttractions = availableAttractions.filter(a => !a.outdoor || a.type === 'water');
          if (coolAttractions.length > 0 && faker.datatype.boolean(0.6)) {
            availableAttractions = coolAttractions;
          }
        }
        
        const attraction = faker.helpers.arrayElement(availableAttractions);
        movement.activity = {
          type: 'attraction',
          name: attraction.name,
          satisfaction: faker.number.int({ min: 1, max: 5 }),
          weatherImpacted: this.isWeatherImpacted(attraction, weather)
        };
        movement.waitTime = this.getWeatherAdjustedWaitTime(weather, attraction);
        movement.duration = attraction.duration + movement.waitTime;
        movement.area = attraction.area;
        break;

      case 'restaurant':
        const restaurant = faker.helpers.arrayElement(RESTAURANTS);
        movement.activity = {
          type: 'restaurant',
          name: restaurant.name,
          spending: faker.number.float({ 
            min: restaurant.avgPrice * 0.7, 
            max: restaurant.avgPrice * 1.3,
            multipleOf: 0.01
          })
        };
        movement.duration = faker.number.int({ min: 30, max: 90 });
        movement.area = restaurant.area;
        break;

      case 'shop': {
        // Shop visits used to fall through to the default branch, which records
        // no venue, so every merchandise purchase had a null location and no
        // sale could be attributed to a shop.
        const shop = faker.helpers.arrayElement(SHOPS);
        movement.activity = {
          type: 'shop',
          name: shop.name,
          shopType: shop.type,
        };
        movement.duration = faker.number.int({ min: 10, max: 30 });
        movement.area = shop.area;
        break;
      }

      case 'walk':
        let newArea;
        if (currentArea === 'Entrance Gates') {
          newArea = 'Main Street Plaza';
        } else {
          const availableAreas = PARK_AREAS.filter(area => area !== currentArea);
          
          const availableAreasFiltered = currentArea === 'Main Street Plaza' ? 
            availableAreas.filter(area => area !== 'Main Street Plaza') : 
            availableAreas;
          
          newArea = faker.helpers.arrayElement(availableAreasFiltered.length > 0 ? availableAreasFiltered : availableAreas);
          
          if (rng.random() < 0.05) { // Log 5% of movements for debugging
            // Per-movement logging: at 800 visitors on a 5s tick this is ~9,600
            // lines/minute (~14M/day), which in a container means the log driver
            // becomes the bottleneck. Gated behind DEBUG_MOVEMENTS.
            if (process.env.DEBUG_MOVEMENTS === 'true') {
              console.log(`Walk from ${currentArea} to ${newArea} (choices: ${availableAreas.join(', ')})`);
            }
          }
        }
        movement.activity = {
          type: 'walk',
          from: currentArea,
          to: newArea
        };
        movement.duration = faker.number.int({ min: 5, max: 15 });
        movement.area = newArea;
        break;

      default:
        movement.duration = faker.number.int({ min: 10, max: 30 });
        movement.activity = { type: activityType };
    }

    return movement;
  }

  getParkAreas() {
    return PARK_AREAS;
  }

  getAttractions() {
    return ATTRACTIONS;
  }

  getRestaurants() {
    return RESTAURANTS;
  }

  getShops() {
    return SHOPS;
  }

  
  getFollowerCount(platform) {
    const ranges = {
      'Instagram': { min: 100, max: 10000 },
      'TikTok': { min: 50, max: 50000 },
      'Twitter': { min: 50, max: 5000 },
      'Facebook': { min: 100, max: 2000 },
      'Snapchat': { min: 50, max: 1000 },
      'Pinterest': { min: 100, max: 3000 },
      'Reddit': { min: 10, max: 1000 }
    };
    
    const range = ranges[platform] || { min: 50, max: 1000 };
    return faker.number.int(range);
  }

  getVisitCount(visitorType) {
    const counts = {
      // A first-timer gets exactly one visit — their first. The original
      // returned 0, which left 25% of the user pool (500 of 2,000) with no
      // visits, and therefore no movements, purchases or social posts: a quarter
      // of the customer base appeared in analytics as entirely inert.
      'first_timer': 1,
      'occasional': faker.number.int({ min: 1, max: 3 }),
      'regular': faker.number.int({ min: 4, max: 12 }),
      'annual_pass': faker.number.int({ min: 10, max: 30 }),
      'vip': faker.number.int({ min: 20, max: 50 })
    };
    
    return counts[visitorType] || 0;
  }

  getTicketType(visitorType) {
    const types = {
      'first_timer': faker.helpers.arrayElement(['1-Day Pass', '2-Day Pass']),
      'occasional': faker.helpers.arrayElement(['1-Day Pass', '2-Day Pass', '3-Day Pass']),
      'regular': faker.helpers.arrayElement(['3-Day Pass', 'Season Pass']),
      'annual_pass': 'Annual Pass',
      'vip': 'VIP Annual Pass'
    };
    
    return types[visitorType] || '1-Day Pass';
  }

  isWeatherImpacted(attraction, weather) {
    if (!weather || !attraction.outdoor) return false;
    
    return weather.condition === 'rain' || 
           weather.condition === 'thunderstorm' || 
           weather.condition === 'snow' ||
           (weather.condition === 'hot' && weather.temperature > 95);
  }

  getWeatherAdjustedWaitTime(weather, attraction) {
    let baseWait = faker.number.int({ min: 5, max: 120 });
    
    if (!weather) return baseWait;
    
    if (attraction.outdoor && (weather.condition === 'rain' || weather.condition === 'thunderstorm')) {
      baseWait *= 0.4;
    } else if (attraction.outdoor && weather.condition === 'snow') {
      baseWait *= 0.3;
    } else if (!attraction.outdoor && (weather.condition === 'rain' || weather.condition === 'hot')) {
      baseWait *= 1.5;
    }
    
    return Math.round(Math.max(baseWait, 2));
  }

  getWeatherAdjustedStayDuration(weather) {
    let baseDuration = faker.number.int({ min: 180, max: 600 });
    
    if (!weather) return baseDuration;
    
    if (weather.condition === 'rain' || weather.condition === 'thunderstorm') {
      baseDuration *= 0.7;
    } else if (weather.condition === 'snow') {
      baseDuration *= 0.6;
    } else if (weather.condition === 'hot' && weather.temperature > 90) {
      baseDuration *= 0.8;
    } else if (weather.condition === 'sunny' && weather.temperature >= 65 && weather.temperature <= 80) {
      baseDuration *= 1.2;
    }
    
    return Math.round(Math.max(baseDuration, 120));
  }

  generateEntryTime(date, weather = null) {
    const baseDate = new Date(startOfDay(date));
    let hourWeights = [
      { value: 8, weight: 15 },
      { value: 9, weight: 25 },
      { value: 10, weight: 20 },
      { value: 11, weight: 15 },
      { value: 12, weight: 10 },
      { value: 13, weight: 8 },
      { value: 14, weight: 7 }
    ];
    
    if (weather) {
      if (weather.condition === 'rain' || weather.condition === 'thunderstorm') {
        hourWeights = hourWeights.map(h => ({
          ...h,
          weight: h.value < 10 ? h.weight * 0.6 : h.weight * 1.4
        }));
      } else if (weather.condition === 'hot' && weather.temperature > 90) {
        hourWeights = hourWeights.map(h => ({
          ...h,
          weight: h.value < 10 ? h.weight * 1.8 : h.weight * 0.4
        }));
      }
    }
    
    // weightedArrayElement returns the VALUE, not the {value, weight} object.
    // The original read `hour.value`, which was undefined, so this returned
    // Invalid Date and generateParkVisit silently fell back to a hardcoded
    // 09:00:00 / 17:00:00 for every visit ever generated — which is why arrival
    // times showed no distribution and the weather-influenced arrival logic
    // documented in PARK_DATA_GENERATION_ALGORITHMS.md never had any effect.
    const hour = faker.helpers.weightedArrayElement(hourWeights);
    return addMinutes(baseDate, hour * 60 + faker.number.int({ min: 0, max: 59 }));
  }

  getArkansasWeatherPatterns(month) {
    const patterns = {
      11: { 
        tempRange: { min: 28, max: 55 },
        conditions: [
          { value: 'sunny', weight: 30 },
          { value: 'cloudy', weight: 40 },
          { value: 'rain', weight: 20 },
          { value: 'snow', weight: 10 }
        ]
      },
      0: { 
        tempRange: { min: 25, max: 50 },
        conditions: [
          { value: 'sunny', weight: 35 },
          { value: 'cloudy', weight: 35 },
          { value: 'rain', weight: 20 },
          { value: 'snow', weight: 10 }
        ]
      },
      1: { 
        tempRange: { min: 32, max: 58 },
        conditions: [
          { value: 'sunny', weight: 40 },
          { value: 'cloudy', weight: 35 },
          { value: 'rain', weight: 20 },
          { value: 'snow', weight: 5 }
        ]
      },
      2: { 
        tempRange: { min: 42, max: 68 },
        conditions: [
          { value: 'sunny', weight: 45 },
          { value: 'cloudy', weight: 30 },
          { value: 'rain', weight: 20 },
          { value: 'thunderstorm', weight: 5 }
        ]
      },
      3: { 
        tempRange: { min: 52, max: 78 },
        conditions: [
          { value: 'sunny', weight: 50 },
          { value: 'cloudy', weight: 25 },
          { value: 'rain', weight: 15 },
          { value: 'thunderstorm', weight: 10 }
        ]
      },
      4: { 
        tempRange: { min: 62, max: 82 },
        conditions: [
          { value: 'sunny', weight: 45 },
          { value: 'cloudy', weight: 25 },
          { value: 'rain', weight: 15 },
          { value: 'thunderstorm', weight: 15 }
        ]
      },
      5: { 
        tempRange: { min: 70, max: 90 },
        conditions: [
          { value: 'sunny', weight: 40 },
          { value: 'hot', weight: 35 },
          { value: 'cloudy', weight: 15 },
          { value: 'thunderstorm', weight: 10 }
        ]
      },
      6: { 
        tempRange: { min: 75, max: 95 },
        conditions: [
          { value: 'hot', weight: 50 },
          { value: 'sunny', weight: 30 },
          { value: 'cloudy', weight: 10 },
          { value: 'thunderstorm', weight: 10 }
        ]
      },
      7: { 
        tempRange: { min: 75, max: 95 },
        conditions: [
          { value: 'hot', weight: 50 },
          { value: 'sunny', weight: 30 },
          { value: 'cloudy', weight: 15 },
          { value: 'thunderstorm', weight: 5 }
        ]
      },
      8: { 
        tempRange: { min: 65, max: 85 },
        conditions: [
          { value: 'sunny', weight: 50 },
          { value: 'cloudy', weight: 30 },
          { value: 'rain', weight: 15 },
          { value: 'thunderstorm', weight: 5 }
        ]
      },
      9: { 
        tempRange: { min: 55, max: 75 },
        conditions: [
          { value: 'sunny', weight: 55 },
          { value: 'cloudy', weight: 30 },
          { value: 'rain', weight: 15 }
        ]
      },
      10: { 
        tempRange: { min: 40, max: 65 },
        conditions: [
          { value: 'sunny', weight: 45 },
          { value: 'cloudy', weight: 35 },
          { value: 'rain', weight: 20 }
        ]
      }
    };
    
    return patterns[month];
  }

  generateHourlyForecast(date, condition, baseTemp) {
    const forecast = [];
    const startHour = 6;
    
    for (let hour = startHour; hour < 22; hour++) {
      const tempVariation = faker.number.int({ min: -3, max: 3 });
      const timeOfDayAdjustment = hour < 12 ? -2 : hour > 18 ? -4 : 2;
      
      forecast.push({
        hour: `${hour.toString().padStart(2, '0')}:00`,
        temperature: Math.max(baseTemp + tempVariation + timeOfDayAdjustment, 20),
        condition: this.getHourlyCondition(condition, hour),
        precipitationChance: this.getPrecipitationChance(condition, hour),
        windSpeed: faker.number.int({ min: 2, max: 15 })
      });
    }
    
    return forecast;
  }

  getHourlyCondition(dayCondition, hour) {
    if (dayCondition === 'thunderstorm') {
      return faker.helpers.arrayElement(['thunderstorm', 'rain', 'cloudy']);
    }
    if (dayCondition === 'rain') {
      return faker.helpers.arrayElement(['rain', 'cloudy', 'drizzle']);
    }
    if (dayCondition === 'snow') {
      return faker.helpers.arrayElement(['snow', 'cloudy', 'flurries']);
    }
    return dayCondition;
  }

  getPrecipitationChance(condition, hour) {
    const baseChances = {
      'sunny': 0, 'hot': 5, 'cloudy': 15, 'rain': 80, 
      'thunderstorm': 85, 'snow': 70, 'drizzle': 60, 'flurries': 50
    };
    
    const afternoonBoost = (hour >= 13 && hour <= 17) ? 10 : 0;
    return Math.min((baseChances[condition] || 0) + afternoonBoost, 100);
  }

  generateMovements() { return []; }
  generatePurchases() { return []; }
  generateInteractions() { return []; }
  calculateVisitMetrics() { return {}; }
  generateSocialPosts(user) {
    const posts = [];
    const platforms = ['twitter', 'instagram', 'facebook'];
    const numPosts = faker.number.int({ min: 0, max: 8 });
    
    const postTemplates = {
      positive: [
        "Amazing day at Magical Adventure Theme Park! #BestDayEver",
        "Just had the best ${food} at ${restaurant}! Highly recommend!",
        "The ${attraction} ride was absolutely incredible! Still shaking!",
        "Can't believe how short the lines are today! Perfect weather too!",
        "My kids are having the time of their lives! Worth every penny!",
        "The new ${area} section is stunning! So many photo opportunities!",
        "Staff here are so friendly and helpful! Great customer service!",
        "Annual pass holder and still discovering new things! Love this place!"
      ],
      neutral: [
        "At Magical Adventure Theme Park today with the family",
        "Trying out the ${food} at ${restaurant}",
        "Waiting in line for ${attraction}",
        "Weather is ${weather} today at the park",
        "Checking out the ${area} area",
        "Lunch break at ${restaurant}",
        "Exploring the park with friends",
        "Second visit this month"
      ],
      negative: [
        "Lines are crazy long today... been waiting for an hour",
        "Food prices are getting out of hand. $${price} for a ${food}?!",
        "${attraction} broke down while we were in line. Disappointed.",
        "Too crowded today. Should have picked a different day.",
        "Parking was a nightmare. Took 30 minutes just to find a spot.",
        "Rain ruined half our day. No refunds offered.",
        "Kids are tired and cranky. Calling it a day early.",
        "Not worth the admission price anymore. Everything costs extra."
      ]
    };
    
    for (let i = 0; i < numPosts; i++) {
      const daysAgo = faker.number.int({ min: 0, max: 365 });
      const postDate = clock.now();
      postDate.setDate(postDate.getDate() - daysAgo);
      
      let sentiment;
      const rand = rng.random();
      if (user.visitorProfile.spendingTier === 'Premium' || user.loyaltyData?.membershipTier === 'VIP') {
        sentiment = rand < 0.7 ? 'positive' : (rand < 0.9 ? 'neutral' : 'negative');
      } else {
        sentiment = rand < 0.5 ? 'positive' : (rand < 0.8 ? 'neutral' : 'negative');
      }
      
      const templates = postTemplates[sentiment];
      let content = faker.helpers.arrayElement(templates);
      
      content = content
        .replace('${food}', faker.helpers.arrayElement(['burger', 'pizza', 'churros', 'ice cream', 'hot dog', 'nachos']))
        .replace('${restaurant}', rng.pick(RESTAURANT_NAMES))
        .replace('${attraction}', rng.pick(this.attractions))
        .replace('${area}', rng.pick(this.areas))
        .replace('${weather}', faker.helpers.arrayElement(['sunny', 'cloudy', 'perfect', 'hot', 'nice']))
        .replace('${price}', faker.number.int({ min: 15, max: 35 }));
      
      const platform = faker.helpers.arrayElement(platforms);
      
      posts.push({
        id: faker.string.uuid(),
        platform,
        content,
        sentiment,
        createdAt: postDate.toISOString(),
        likes: sentiment === 'positive' ? faker.number.int({ min: 5, max: 150 }) : faker.number.int({ min: 0, max: 30 }),
        comments: faker.number.int({ min: 0, max: 20 }),
        shares: sentiment === 'positive' ? faker.number.int({ min: 0, max: 25 }) : faker.number.int({ min: 0, max: 5 }),
        hashtags: this.generateHashtags(sentiment),
        location: rng.pick([null, `${PARK_NAME} Theme Park`, ...this.areas])
      });
    }
    
    posts.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    
    return posts;
  }
  
  generateHashtags(sentiment) {
    const hashtags = {
      positive: ['#MagicalAdventure', '#BestDayEver', '#ThemeParkFun', '#FamilyTime', '#MakingMemories', '#ParkLife'],
      neutral: ['#ThemePark', '#DayOut', '#Weekend', '#Family', '#Adventure'],
      negative: ['#Disappointed', '#LongLines', '#Overpriced', '#NeverAgain', '#BadExperience']
    };
    
    const sentimentTags = hashtags[sentiment] || hashtags.neutral;
    const numTags = faker.number.int({ min: 1, max: 3 });
    return faker.helpers.arrayElements(sentimentTags, numTags);
  }
}

module.exports = { ThemeParkDataGenerator };