import XCTest
import UIKit

@MainActor final class NativeTests: XCTestCase {
 let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
 let fixtureURL = "FIXTURE_URL"
 let diagnosticsURL = "DIAGNOSTICS_URL"
 func status() async throws -> [String:Any] {
  let (data,_) = try await URLSession.shared.data(from: URL(string: diagnosticsURL)!)
  return try JSONSerialization.jsonObject(with:data) as! [String:Any]
 }
 func evidence(_ name:String) { let item=XCTAttachment(screenshot:safari.screenshot());item.name=name;item.lifetime = .keepAlways;add(item) }
 func waitText(_ text:String) { XCTAssertTrue(safari.staticTexts.containing(NSPredicate(format:"label CONTAINS %@",text)).firstMatch.waitForExistence(timeout:15),text) }
 func testNativeTakeover() async throws {
  continueAfterFailure=false
  let app=XCUIApplication();app.launchArguments=[fixtureURL];app.launch()
  XCTAssertTrue(safari.wait(for:.runningForeground,timeout:20))
  // Safari's first-launch UI is unique to this disposable simulator.
  for label in ["Continue", "Not Now", "Use Safari"] { let button=safari.buttons[label]; if button.waitForExistence(timeout:1) {button.tap()} }
  let signIn=safari.links["Owner sign-in"]
  if !signIn.waitForExistence(timeout:3) && safari.buttons["ReloadButton"].exists { safari.buttons["ReloadButton"].tap() }
  XCTAssertTrue(signIn.waitForExistence(timeout:15));signIn.tap(); if !safari.webViews.textFields.firstMatch.waitForExistence(timeout:3) { signIn.tap() }
  let user=safari.webViews.textFields.firstMatch
  XCTAssertTrue(user.waitForExistence(timeout:10));user.tap();user.typeText("native-owner")
  let password=safari.webViews.secureTextFields.firstMatch;password.tap();password.typeText("synthetic-owner-password")
  safari.buttons["Sign in"].tap();waitText("Private control:")
  let notNow=safari.buttons["Not Now"];if notNow.waitForExistence(timeout:3){notNow.tap()}
  XCTAssertFalse(safari.alerts.firstMatch.exists)
  evidence("owner-authenticated-private-page")
  safari.buttons["ReloadButton"].tap();waitText("Private control:")
  let image=safari.images["Private host browser"]
  XCTAssertTrue(image.waitForExistence(timeout:15))
  let loaded=expectation(for:NSPredicate { _,_ in image.frame.height > 150 },evaluatedWith:nil)
  await fulfillment(of:[loaded],timeout:10)
  XCTAssertLessThanOrEqual(image.frame.width,safari.frame.width+2)
  XCTAssertFalse(safari.buttons["Zoom in private view"].exists)
  XCTAssertFalse(safari.buttons["Zoom out private view"].exists)
  XCTAssertFalse(safari.buttons["Reset view"].exists)
  for orientation in [UIDeviceOrientation.landscapeLeft,.portrait,.landscapeLeft,.portrait] {
   XCUIDevice.shared.orientation=orientation
   try await Task.sleep(nanoseconds:300_000_000)
   let fit=image.frame
   XCTAssertEqual(fit.width/fit.height,960.0/540.0,accuracy:0.03,"Aspect ratio preserved at fit")
   XCTAssertGreaterThanOrEqual(fit.minX,0);XCTAssertGreaterThanOrEqual(fit.minY,0)
   XCTAssertLessThanOrEqual(fit.maxX,safari.frame.maxX+2);XCTAssertLessThanOrEqual(fit.maxY,safari.frame.maxY+2)
   XCTAssertTrue(safari.staticTexts["View 100%"].exists)
  }
  let baseFrame=image.frame
  let beforeZoom=(try await status())["inputActions"] as? [String] ?? []
  image.pinch(withScale:2.0,velocity:1.0)
  try await Task.sleep(nanoseconds:300_000_000)
  evidence("pinch-zoomed-view")
  XCTAssertFalse(safari.staticTexts["View 100%"].exists,"Pinch must zoom private view")
  let zoomActions=(try await status())["inputActions"] as? [String] ?? []
  XCTAssertEqual(zoomActions,beforeZoom,"Pinch must not send a host input")
  // Pan within the original visible screenshot bounds, not the expanded image bounds.
  let root=safari.coordinate(withNormalizedOffset:.zero)
  let center=root.withOffset(CGVector(dx:baseFrame.midX,dy:baseFrame.midY))
  let beforePanFrame=image.frame
  center.press(forDuration:0.05,thenDragTo:root.withOffset(CGVector(dx:baseFrame.midX-55,dy:baseFrame.midY-25)))
  let afterPanFrame=image.frame
  XCTAssertGreaterThan(abs(afterPanFrame.minX-beforePanFrame.minX)+abs(afterPanFrame.minY-beforePanFrame.minY),10,"Zoomed drag must move image")
  let panActions=(try await status())["inputActions"] as? [String] ?? []
  XCTAssertEqual(panActions,beforeZoom,"Zoomed pan must not scroll host")
  let zoomFrame=image.frame
  print("ZOOM FRAME",zoomFrame,"BASE",baseFrame)
  let clicksBefore=((try await status())["hostClicks"] as? [[String:Any]] ?? []).count
  root.withOffset(CGVector(dx:baseFrame.minX+12,dy:baseFrame.minY+20)).tap()
  root.withOffset(CGVector(dx:baseFrame.maxX-12,dy:baseFrame.maxY-20)).tap()
  try await Task.sleep(nanoseconds:300_000_000)
  let clicks=(try await status())["hostClicks"] as? [[String:Any]] ?? []
  XCTAssertEqual(clicks.count,clicksBefore+2,"Both zoomed edge taps must reach host")
  if clicks.count >= 2 {
   let a=clicks[clicks.count-2],b=clicks[clicks.count-1]
   XCTAssertEqual(a["width"] as? Int,960);XCTAssertEqual(a["height"] as? Int,540)
   // Safari AX clips the image's reported origin at the screen edge. Compare
   // deltas (translation cancels) against its measured full transformed size.
   XCTAssertEqual((b["x"] as? Double ?? -100)-(a["x"] as? Double ?? -100),(baseFrame.width-24)/zoomFrame.width*960,accuracy:4,"Inverse x spacing")
   XCTAssertEqual((b["y"] as? Double ?? -100)-(a["y"] as? Double ?? -100),(baseFrame.height-40)/zoomFrame.height*540,accuracy:4,"Inverse y spacing")

  }
  let beforeOutWidth=image.frame.width
  image.pinch(withScale:0.6,velocity:-1.0)
  XCTAssertLessThan(image.frame.width,beforeOutWidth,"Pinch inward must shrink private image")
  evidence("pinch-out-view")
  image.pinch(withScale:0.1,velocity:-1.0);XCTAssertTrue(safari.staticTexts["View 100%"].exists)
  evidence("before-swipe");print("IMAGE FRAME",image.frame)
  image.swipeUp()
  try await Task.sleep(nanoseconds:500_000_000)
  let scrollStatus=try await status();print("SYNTHETIC INPUT ACTIONS",scrollStatus["inputActions"] ?? []);evidence("after-swipe");XCTAssertGreaterThan(scrollStatus["scrollCount"] as? Int ?? 0,0)
  image.swipeDown()
  try await Task.sleep(nanoseconds:500_000_000)
  let timing=safari.staticTexts.containing(NSPredicate(format:"label BEGINSWITH %@","Gesture timing ")).firstMatch
  XCTAssertTrue(timing.waitForExistence(timeout:5));print(timing.label)

  // Real Safari pointer coordinates through the screenshot to the same host tab.
  image.coordinate(withNormalizedOffset:CGVector(dx:0.0833,dy:0.0833)).tap()
  image.pinch(withScale:2.0,velocity:1.0)
  let typing=safari.webViews.textViews.firstMatch
  typing.tap();XCTAssertTrue(safari.keyboards.firstMatch.waitForExistence(timeout:5));typing.typeText("native-user")
  safari.buttons["Send text"].tap()
  let sent=expectation(for:NSPredicate { _,_ in !(typing.value as? String ?? "").contains("native-user") },evaluatedWith:nil)
  await fulfillment(of:[sent],timeout:5)
  evidence("keyboard-send-cleared")
  XCTAssertFalse(safari.staticTexts["View 100%"].exists,"Keyboard entry preserves local zoom")
  // Reset browser page scroll to make the screenshot visible after keyboard input.
  try await Task.sleep(nanoseconds:300_000_000)
  image.pinch(withScale:0.1,velocity:-1.0)
  XCTAssertTrue(safari.staticTexts["View 100%"].exists,"Pinch returns to fitted view")
  image.coordinate(withNormalizedOffset:CGVector(dx:0.0833,dy:0.1852)).tap()
  typing.tap();UIPasteboard.general.string="synthetic-native-paste";typing.press(forDuration:1.2)
  let paste=safari.menuItems["Paste"]
  if paste.waitForExistence(timeout:3) {paste.tap()} else {let alternate=safari.buttons["Paste"];XCTAssertTrue(alternate.waitForExistence(timeout:3));alternate.tap()}
  let allow=safari.buttons["Allow Paste"];if allow.waitForExistence(timeout:2){allow.tap()}
  XCTAssertEqual(typing.value as? String,"synthetic-native-paste")
  safari.buttons["Send text"].tap();safari.buttons["Enter"].tap()
  var data=try await status();for _ in 0..<20 {if data["loginCount"] as? Int == 1 {break};try await Task.sleep(nanoseconds:200_000_000);data=try await status()}
  print("SYNTHETIC LOGIN DIAGNOSTICS",data["loginAttempts"] ?? [],data["hostClicks"] ?? [],data["inputActions"] ?? [])
  XCTAssertEqual(data["loginCount"] as? Int,1)
  let keyboardDone=safari.buttons["Done"]
  if keyboardDone.exists {keyboardDone.tap()}
  XCTAssertEqual(data["mode"] as? String,"private")
  XCTAssertEqual((data["video"] as? [String:Any])?["blank"] as? Bool,true)
  image.pinch(withScale:2.0,velocity:1.0)
  let zoomLabel=safari.staticTexts.matching(NSPredicate(format:"label MATCHES %@","View [0-9]+%")).firstMatch.label
  XCUIDevice.shared.orientation = .landscapeLeft
  XCTAssertTrue(safari.staticTexts[zoomLabel].waitForExistence(timeout:5),"Rotation preserves zoom")
  let beforeLandscape=(try await status())["inputActions"] as? [String] ?? []
  safari.buttons["Scroll up"].tap()
  try await Task.sleep(nanoseconds:400_000_000)
  let landscapeStatus=try await status();XCTAssertEqual(landscapeStatus["mode"] as? String,"private")
  let afterLandscape=landscapeStatus["inputActions"] as? [String] ?? []
  XCTAssertGreaterThan(afterLandscape.count,beforeLandscape.count);XCTAssertEqual(afterLandscape.last,"scroll")
  evidence("landscape-private-control")
  XCUIDevice.shared.orientation = .portrait
  XCTAssertTrue(safari.staticTexts[zoomLabel].waitForExistence(timeout:5),"Repeated rotation preserves zoom")
  safari.buttons["Done — resume display"].tap()
  for _ in 0..<40 {data=try await status();if ((data["video"] as? [String:Any])?["frames"] as? Int ?? 0) > 0 || data["resumeError"] is String {break};try await Task.sleep(nanoseconds:250_000_000)}
  print("NATIVE RESUME",data["resumeError"] ?? "none",data["mode"] ?? "unknown")
  XCTAssertFalse(data["resumeError"] is String,"Resume error: \(data["resumeError"] ?? "none")")
  waitText("Display resumed")
  for _ in 0..<40 {data=try await status();if (data["video"] as? [String:Any])?["playing"] as? Bool == true {break};try await Task.sleep(nanoseconds:250_000_000)}
  XCTAssertEqual(data["mode"] as? String,"public")
  XCTAssertEqual((data["video"] as? [String:Any])?["playing"] as? Bool,true)
  let firstFrames=(data["video"] as? [String:Any])?["frames"] as? Int ?? 0
  try await Task.sleep(nanoseconds:1_000_000_000);data=try await status()
  XCTAssertGreaterThan((data["video"] as? [String:Any])?["frames"] as? Int ?? 0,firstFrames)
  evidence("done-public-playback")
  // Reopen same non-capability link with owner cookie to enter private mode again.
  app.launch();XCTAssertTrue(safari.wait(for:.runningForeground,timeout:15));waitText("Private control:")
  safari.buttons["Cancel — keep display private"].tap();waitText("Display remains private")
  data=try await status();XCTAssertEqual(data["mode"] as? String,"private")
  evidence("cancel-remains-private")

 }
}
