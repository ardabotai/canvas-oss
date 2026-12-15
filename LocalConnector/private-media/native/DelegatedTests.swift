import XCTest
import UIKit
@MainActor final class NativeTests: XCTestCase {
 let safari=XCUIApplication(bundleIdentifier:"com.apple.mobilesafari")
 func waitText(_ text:String){XCTAssertTrue(safari.staticTexts.containing(NSPredicate(format:"label CONTAINS %@",text)).firstMatch.waitForExistence(timeout:20),text)}
 func testDelegatedLink() async throws {
  continueAfterFailure=false
  let app=XCUIApplication();app.launchArguments=["FIXTURE_URL"];app.launch()
  XCTAssertTrue(safari.wait(for:.runningForeground,timeout:20))
  for label in ["Continue","Not Now","Use Safari"] {let b=safari.buttons[label];if b.waitForExistence(timeout:1){b.tap()}}
  waitText("Private control:")
  XCTAssertFalse(safari.links["Owner sign-in"].exists)
  safari.buttons["ReloadButton"].tap();waitText("Private control:")
  let image=safari.images["Private host browser"]
  XCTAssertTrue(image.waitForExistence(timeout:15))
  try await Task.sleep(nanoseconds:500_000_000)
  XCTAssertFalse(safari.buttons["Reset view"].exists)
  image.pinch(withScale:2,velocity:1)
  try await Task.sleep(nanoseconds:300_000_000)
  XCTAssertFalse(safari.staticTexts["View 100%"].exists)
  XCUIDevice.shared.orientation = .landscapeLeft
  try await Task.sleep(nanoseconds:500_000_000)
  XCUIDevice.shared.orientation = .portrait
  image.pinch(withScale:0.25,velocity:-1)
  safari.buttons["Tab"].tap()
  let text=safari.textViews.firstMatch
  XCTAssertTrue(text.waitForExistence(timeout:10));text.tap();text.typeText("SYNTHETIC-SAFARI-INPUT")
  safari.buttons["Send text"].tap()
  safari.buttons["Done — resume display"].tap();waitText("Control ended. Display resumed.")
  let evidence=XCTAttachment(screenshot:safari.screenshot());evidence.name="delegated-link-ended";evidence.lifetime = .keepAlways;add(evidence)
 }
}
