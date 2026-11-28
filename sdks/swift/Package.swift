// swift-tools-version:5.9
// SDK Meridian pour caisses iPad, iPhone et Mac. Aucune dépendance.
import PackageDescription

let package = Package(
    name: "Meridian",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [.library(name: "Meridian", targets: ["Meridian"])],
    targets: [
        .target(name: "Meridian"),
        // Test de bout en bout contre une API Meridian en mode test : swift run MeridianSmoke
        .executableTarget(name: "MeridianSmoke", dependencies: ["Meridian"]),
    ]
)
