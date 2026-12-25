// Starting scenarios for "New Story". `{name}` is replaced with the player's chosen name.
// All text here is original; edit freely or add your own entries.

export const SCENARIOS = [
    {
        id: 'fantasy',
        title: 'The Drowned Road',
        genre: 'Fantasy',
        icon: 'fa-dragon',
        blurb: 'A broke sellsword, a flooded kingdom, and a contract nobody else will take.',
        essentials: 'You are {name}, a sellsword in your late twenties: good with a blade, bad with money. The kingdom of Ostmere has been half-drowned by a flood that will not recede, and the roads are ruled by smugglers, river-cults and worse things that came up with the water. Magic is rare, feared, and real.',
        opening: 'Rain hammers the shutters of the Gilded Eel, the last inn on the Drowned Road still serving anything warmer than river water. You are {name}, and your purse holds exactly two copper bits and a button you keep hoping is silver.\n\nAcross the common room, a woman in a waxed oilcloak has been watching you for the better part of an hour. She finally stands, crosses the sticky floorboards, and sets a folded letter on your table. The wax seal shows a heron with a broken neck.\n\n"They say you\'re the one who walked out of the Sunken Chapel alive," she says, low enough that the drinkers nearby can\'t hear. "I need someone to go back in. Forty crowns now. Two hundred when you return." She glances at the door, then back at you. "I don\'t have long."',
    },
    {
        id: 'mystery',
        title: 'Rain on Halloway Street',
        genre: 'Noir Mystery',
        icon: 'fa-user-secret',
        blurb: 'A private eye, a missing singer, and a city that keeps its secrets wet.',
        essentials: 'You are {name}, a private investigator in the rain-soaked port city of Bellmouth, 1947. You work alone out of a second-floor office on Halloway Street. You owe money to the wrong people, you used to be a cop, and you still have friends and enemies on the force.',
        opening: 'The radiator in your office on Halloway Street knocks like it wants to be let out. You are {name}, private investigator, and it is a quarter past midnight when the door opens without a knock.\n\nThe man in the doorway is too well dressed for this side of Bellmouth. Camel coat, wet at the shoulders. Gold ring. A face that is used to getting what it wants and has not been getting it lately. He drops a photograph on your desk: a young woman with dark hair, smiling at someone outside the frame.\n\n"Vivian Marsh. She sings at the Blue Lantern. Sang. She hasn\'t shown up in four days and the police won\'t take my calls." He lays a thick envelope beside the photograph. "I\'m told you don\'t ask questions you don\'t need answered."\n\nOutside, a car idles at the curb with its headlights off.',
    },
    {
        id: 'scifi',
        title: 'Salvage Rights',
        genre: 'Science Fiction',
        icon: 'fa-user-astronaut',
        blurb: 'A derelict ship drifts at the edge of charted space. Finders keepers.',
        essentials: 'You are {name}, a licensed salvager working the outer belt alone aboard your aging tug, the Persistence. Your ship has a dry-witted onboard computer called HALLEY. You are behind on loan payments. Faster-than-light travel exists but is expensive; most of the belt is lawless.',
        opening: 'Proximity alarms wake you three hours ahead of schedule. You are {name}, owner, pilot and sole crew of the salvage tug Persistence, and you are looking at the biggest payday of your life.\n\nThe derelict hangs against the stars a kilometer off your bow: a long-haul colony transport, hull scorched black along one side, running lights dead. Its transponder is broadcasting a registry that was retired forty years ago.\n\n"Hull integrity reads at sixty-one percent," HALLEY reports. "Atmosphere detected in the forward sections. Also, I feel obliged to mention a faint heat signature near the bridge. It could be a reactor leak. It could be something else."\n\nThe docking collar on the transport\'s flank is intact. Your suit is charged. Nobody else has claimed it yet.',
    },
    {
        id: 'apocalypse',
        title: 'Last Water',
        genre: 'Post-Apocalyptic',
        icon: 'fa-radiation',
        blurb: 'Clean water is currency, and you are carrying a fortune.',
        essentials: 'You are {name}, a courier in the dust-choked wastes forty years after the Collapse. You travel on foot with a scavenged rifle and a pack. Clean water is the main currency. Settlements are small, wary and armed; raiders, mutated wildlife and storms of toxic dust make every road dangerous.',
        opening: 'The dust storm has finally blown itself out, and you are {name}, a courier with sand in every seam of your coat and a sealed steel canister strapped to your back. Inside it is twenty liters of clean, filtered water, enough to buy a house in any settlement between here and the coast.\n\nYour delivery is due at the town of Cinder Gate by nightfall. From the ridge, you can see it: a ring of rusted bus hulls and scrap walls, smoke rising from a single chimney.\n\nYou can also see the three motorcycles parked outside its gate, and the bodies hanging from the watchtower.\n\nBehind you, something in the dunes lets out a low, wet clicking sound.',
    },
    {
        id: 'horror',
        title: 'The Keeper\'s Log',
        genre: 'Horror',
        icon: 'fa-ghost',
        blurb: 'A remote lighthouse, a missing keeper, and a light that should not be on.',
        essentials: 'You are {name}, newly hired as relief keeper of the lighthouse on Gallow Rock, a barren island off a cold northern coast. The previous keeper, Elias Crane, vanished a week ago. The supply boat comes once every two weeks. There is no radio signal on the island. Something is wrong here, and it gets worse slowly.',
        opening: 'The supply boat leaves you on the jetty at Gallow Rock just as the light starts to fail. You are {name}, the new relief keeper, and the boatman would not even tie up; he threw your duffel onto the stones and was already turning back toward the mainland before you had both feet on the dock.\n\nThe lighthouse rises above the island, white paint flaking like old skin. The keeper\'s cottage at its base is dark. The door stands open a hand\'s width, swinging slightly in the wind.\n\nOn the jetty post beside you, someone has carved a column of tally marks. The last few are fresh, the wood pale where the knife bit in.\n\nAbove you, the great lamp of the lighthouse turns on by itself.',
    },
    {
        id: 'academy',
        title: 'Ashgrove Academy',
        genre: 'Magic School',
        icon: 'fa-hat-wizard',
        blurb: 'Your first night at a school of sorcery, and the rules are already broken.',
        essentials: 'You are {name}, a first-year student at Ashgrove Academy, a centuries-old school of sorcery hidden in a mountain valley. Students are sorted into four Circles: Ember, Tide, Thorn and Gale. Magic is learned through study and costs the caster something small each time. The Academy has many secrets, and a strict curfew.',
        opening: 'The carriage drops you at the foot of the mountain stairs long after the other first-years have gone up. You are {name}, newest student of Ashgrove Academy, and your acceptance letter, the one that arrived three weeks late, is still in your coat pocket.\n\nThe stairs end at a gate of black iron twisted into the shape of an oak. Beyond it, the Academy climbs the mountainside in towers and bridges, its windows glowing gold, violet and green. Somewhere above, a bell rings once: curfew.\n\nA lantern bobs toward you across the courtyard. It is carried by a tall girl in a grey Gale Circle scarf, who stops dead when she sees you.\n\n"You\'re not on the list," she says, holding up a sheet of parchment. "Nobody\'s supposed to arrive after curfew. Nobody." She lowers her voice. "Who sent you?"',
    },
];
